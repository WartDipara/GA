import hashlib
import os

from game_automation.errors import ErrorCode, FrameworkError


def verify_apk_identity(stream, metadata):
    """Check the open APK so callers can read the same file they verified."""
    if os.fstat(stream.fileno()).st_size != metadata["sizeBytes"]:
        raise FrameworkError(ErrorCode.LOCAL_APK_CHANGED)
    if hashlib.file_digest(stream, "sha256").hexdigest() != metadata["sha256"]:
        raise FrameworkError(ErrorCode.LOCAL_APK_CHANGED)
    stream.seek(0)
