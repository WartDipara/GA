import hashlib
import os
import re
import stat
import tempfile
import zipfile
import zlib
from dataclasses import dataclass

from game_automation.errors import ErrorCode, FrameworkError
from game_automation.utilities.values import uid

from .apk_identity import verify_apk_identity
from .preprocessing import ready_apk


@dataclass(frozen=True)
class ElfFormat:
    machine: int
    elf_class: int
    header_size: int


ABI_FORMATS = {
    "armeabi-v7a": ElfFormat(40, 1, 52),
    "arm64-v8a": ElfFormat(183, 2, 64),
    "x86": ElfFormat(3, 1, 52),
    "x86_64": ElfFormat(62, 2, 64),
    "riscv64": ElfFormat(243, 2, 64),
}
ELF_SHARED_OBJECT = 3
ELF_LITTLE_ENDIAN = 1
ELF_CURRENT_VERSION = 1
MAX_LIBRARY_BYTES = 512 * 1024 * 1024
READ_CHUNK_BYTES = 1024 * 1024
LIBRARY_NAME = re.compile(r"lib[A-Za-z0-9_+.-]+\.so")
INPUT_RECORDED = "factory.native_input.recorded"


class NativeAnalysisInput:
    """Prepare one exact APK member for offline native analysis.

    The digest and extracted input come from the same stream so the analyzer can cite the exact
    bytes the factory checked.
    """

    def __init__(self, store):
        self.store = store

    def prepare(self, source_run, index, abi, library):
        elf_format = ABI_FORMATS.get(abi)
        if elf_format is None or not LIBRARY_NAME.fullmatch(library):
            raise FrameworkError(
                ErrorCode.INVALID_NATIVE_LIBRARY, "Select a supported Android ABI and library name"
            )

        item = ready_apk(self.store, source_run, index)
        metadata = item["metadata"]
        apk_path = self.store.artifact_path(source_run, item["apk_ref"])
        archive_member = f"lib/{abi}/{library}"
        input_id = uid("native_input")
        reference = f"factory/native/{input_id}/{library}"
        destination = self.store.artifact_path(source_run, reference)
        library_sha256 = self._extract(apk_path, metadata, archive_member, elf_format, destination)
        payload = {
            "input_id": input_id,
            "apk_index": index,
            "apk_ref": item["apk_ref"],
            "apk_sha256": metadata["sha256"],
            "package": metadata["packageName"],
            "abi": abi,
            "elf_machine": elf_format.machine,
            "archive_member": archive_member,
            "library_ref": reference,
            "library_sha256": library_sha256,
        }
        self.store.event(source_run, INPUT_RECORDED, payload)
        result = {"run_id": source_run, **payload}
        return result

    @staticmethod
    def _extract(apk_path, metadata, member, elf_format, destination):
        try:
            with apk_path.open("rb") as apk:
                verify_apk_identity(apk, metadata)
                with zipfile.ZipFile(apk) as archive:
                    matches = [entry for entry in archive.infolist() if entry.filename == member]
                    if len(matches) != 1:
                        raise FrameworkError(
                            ErrorCode.INVALID_NATIVE_LIBRARY,
                            "Expected exactly one library at the selected APK member",
                        )
                    entry = matches[0]
                    mode = stat.S_IFMT(entry.external_attr >> 16)
                    if mode not in (0, stat.S_IFREG) or not (
                        elf_format.header_size <= entry.file_size <= MAX_LIBRARY_BYTES
                    ):
                        raise FrameworkError(ErrorCode.INVALID_NATIVE_LIBRARY)
                    with archive.open(entry) as stream:
                        return NativeAnalysisInput._publish_library(
                            stream, elf_format, destination
                        )
        except (FileNotFoundError, IsADirectoryError) as exc:
            raise FrameworkError(ErrorCode.LOCAL_APK_CHANGED) from exc
        except (
            OSError, EOFError, zipfile.BadZipFile, NotImplementedError, RuntimeError, zlib.error
        ) as exc:
            raise FrameworkError(ErrorCode.INVALID_APK) from exc

    @staticmethod
    def _publish_library(stream, elf_format, destination):
        header = stream.read(elf_format.header_size)
        NativeAnalysisInput._verify_header(header, elf_format)
        digest = hashlib.sha256(header)
        destination.parent.mkdir(parents=True, exist_ok=True)
        handle, temporary = tempfile.mkstemp(dir=destination.parent)
        try:
            with os.fdopen(handle, "wb") as output:
                output.write(header)
                while chunk := stream.read(READ_CHUNK_BYTES):
                    output.write(chunk)
                    digest.update(chunk)
                output.flush()
                os.fsync(output.fileno())
            os.replace(temporary, destination)
        finally:
            try:
                os.unlink(temporary)
            except FileNotFoundError:
                pass
        return digest.hexdigest()

    @staticmethod
    def _verify_header(header, elf_format):
        expected_ident = bytes((elf_format.elf_class, ELF_LITTLE_ENDIAN, ELF_CURRENT_VERSION))
        if (
            len(header) != elf_format.header_size
            or header[:4] != b"\x7fELF"
            or header[4:7] != expected_ident
            or int.from_bytes(header[16:18], "little") != ELF_SHARED_OBJECT
            or int.from_bytes(header[18:20], "little") != elf_format.machine
            or int.from_bytes(header[20:24], "little") != ELF_CURRENT_VERSION
        ):
            raise FrameworkError(
                ErrorCode.INVALID_NATIVE_LIBRARY, "ELF header does not match the selected ABI"
            )
