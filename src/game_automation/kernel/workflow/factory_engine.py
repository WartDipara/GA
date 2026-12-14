"""Identify native engine candidates from the APK's library inventory."""

from zipfile import BadZipFile, ZipFile

from game_automation.contracts import validate
from game_automation.errors import ErrorCode, FrameworkError

from .apk_identity import verify_apk_identity
from .preprocessing import ready_apk

SUPPORTED_ABIS = frozenset({"arm64-v8a", "armeabi-v7a", "x86", "x86_64", "riscv64"})
ENGINE_LIBRARIES = {
    "libcocos.so": "cocos",
    "libcocos2d.so": "cocos",
    "libcocos2dcpp.so": "cocos",
    "libcocos2dlua.so": "cocos",
    "libcocos2djs.so": "cocos",
    "libunity.so": "unity",
    "libil2cpp.so": "unity",
    "libUE4.so": "unreal",
    "libUnreal.so": "unreal",
}


def inspect_engine(store, source_run, index):
    """Inspect only factory inputs and bind the inventory to verified bytes."""
    item = ready_apk(store, source_run, index)
    path = store.artifact_path(source_run, item["apk_ref"])
    metadata = dict(item["metadata"])
    try:
        with path.open("rb") as apk:
            verify_apk_identity(apk, metadata)
            with ZipFile(apk) as archive:
                metadata["engine_profile"] = engine_inventory(archive)
    except (OSError, BadZipFile) as exc:
        raise FrameworkError(ErrorCode.LOCAL_APK_CHANGED) from exc
    validate(store.root / "contracts/v1", "apk-metadata", metadata)
    return metadata


def engine_inventory(archive):
    """Use archive metadata only so inventory does not load game code."""
    abis = set()
    candidates = set()
    markers = set()
    for entry in archive.infolist():
        parts = entry.filename.split("/")
        if len(parts) != 3 or parts[0] != "lib" or parts[1] not in SUPPORTED_ABIS:
            continue
        abi, library = parts[1:]
        if not library.endswith(".so"):
            continue
        abis.add(abi)
        family = ENGINE_LIBRARIES.get(library)
        if family:
            candidates.add(family)
            markers.add(entry.filename)
    engine = next(iter(candidates)) if len(candidates) == 1 else None
    result = {
        "engine": engine,
        "candidates": sorted(candidates),
        "abis": sorted(abis),
        "markers": sorted(markers),
    }
    return result
