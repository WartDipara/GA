"""Resolve a test APK once for both standalone and composed preparation."""

from game_automation.contracts import validate
from game_automation.errors import ErrorCode, FrameworkError

from .preprocessing import ready_apk


def preparation_task(
    store, source_run, index, instance_index, adopt_existing=False, *, artifact_id=None
):
    """Use the installable file's workspace for reservations and unresolved actions.

    A replacement has its own immutable preprocessing item. The original download only
    supplies provenance and must never take ownership of the replacement's actions.
    """
    artifact = None
    if artifact_id is not None:
        artifact = store.available_artifact(artifact_id)
        validate(store.root / "contracts/v1", "published-artifact", artifact)
        source_run = artifact["source_run"]
        index = artifact["apk_index"]
    if index is None or index < 0 or instance_index < 0:
        raise FrameworkError(ErrorCode.DEVICE_SELECTION_REQUIRED)
    item = ready_apk(store, source_run, index)
    task = {
        "kind": "device_preparation",
        "target": item["metadata"]["packageName"],
        "source_run": source_run,
        "apk_index": index,
        "instance_index": instance_index,
        "metadata": item["metadata"],
        "adopt_existing": adopt_existing,
    }
    if artifact is not None:
        if (
            artifact["apk_ref"] != item["apk_ref"]
            or artifact["sha256"] != item["metadata"]["sha256"]
        ):
            raise FrameworkError(ErrorCode.LOCAL_APK_CHANGED)
        task["artifact_id"] = artifact_id
    return task


def installation_path(store, task):
    """Recheck the checkpoint before the installer hashes the file and opens a device session."""
    source = task["source_run"]
    item = ready_apk(store, source, task["apk_index"])
    if task["metadata"] != item["metadata"]:
        raise FrameworkError(ErrorCode.LOCAL_APK_CHANGED)
    return store.artifact_path(source, item["apk_ref"])
