import re
import xml.etree.ElementTree as ET
from pathlib import Path

from runtime import same_runtime, snapshot
from screen_review import reject_frame, reviewed_frame

from game_automation.errors import ErrorCode, FrameworkError


async def read_controls(device, display):
    if display["display_id"] != 0:
        await device.commands.event(
            "ui_tree", {"status": "unavailable", "reason": "non-default-display"}
        )
        controls = []
        return controls
    try:
        output = await device.run(
            "shell", "uiautomator", "dump", "/dev/stdout", raw=True, allow_failure=True
        )
        if output["exit_code"]:
            raise FrameworkError(ErrorCode.INVALID_ADB_OUTPUT)
        text = output["data"].decode("utf-8", errors="replace")
        start, end = text.find("<?xml"), text.rfind("</hierarchy>")
        if start < 0 or end < 0:
            raise ET.ParseError("Hierarchy XML is missing")
        root = ET.fromstring(text[start : end + len("</hierarchy>")])
    except FrameworkError as exc:
        if exc.code in (ErrorCode.TRACE_UNAVAILABLE, ErrorCode.CANCELLED, ErrorCode.CLOSED):
            raise
        await device.commands.event("ui_tree", {"status": "unavailable", "error": exc.code})
        controls = []
        return controls
    except ET.ParseError:
        await device.commands.event("ui_tree", {"status": "malformed"})
        controls = []
        return controls
    controls = []
    parents = {child: parent for parent in root.iter() for child in parent}
    for node in root.iter("node"):
        values = node.attrib
        if values.get("package") != display["package_name"]:
            continue
        bounds = re.fullmatch(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", values.get("bounds", ""))
        if bounds is None:
            continue
        rectangle = list(map(int, bounds.groups()))
        label = values.get("text", "") or values.get("content-desc", "")
        sensitive = values.get("password") == "true" or values.get("class", "").endswith("EditText")
        parent = parents.get(node)
        ancestors = []
        while parent is not None:
            ancestors.append(parent.attrib.get("resource-id", "") or parent.attrib.get("class", ""))
            parent = parents.get(parent)
        control = {
            "resource_id": device.commands.sanitize(values.get("resource-id", "")),
            "label": "" if sensitive else device.commands.sanitize(label),
            "class_name": device.commands.sanitize(values.get("class", "")),
            "bounds": rectangle,
            "clickable": values.get("clickable") == "true",
            "sensitive": values.get("password") == "true",
            "scrollable": values.get("scrollable") == "true",
            "enabled": values.get("enabled") != "false",
            "container_ref": device.commands.sanitize("/".join(reversed(ancestors)))[-2000:],
        }
        controls.append(control)
    controls = controls[:500]
    await device.commands.event(
        "ui_tree", {"status": "available", "controls": len(controls), "display_id": 0}
    )
    return controls


async def capture(device, request):
    approved = request.get("reviewed_frames", ())
    if not approved:
        await reject_frame(device, "missing-screen-review")
    before = await snapshot(device, request["package_name"])
    display = before["focused_display"]
    if display is None:
        raise FrameworkError(ErrorCode.DEVICE_OBSERVATION_UNSTABLE)
    controls = await read_controls(device, display)
    masks = request["sensitive_regions"]
    sanitized, checksum = await reviewed_frame(device, display, masks, approved)
    after = await snapshot(device, request["package_name"])
    if not same_runtime(before, after):
        raise FrameworkError(ErrorCode.DEVICE_OBSERVATION_UNSTABLE)
    workspace = Path(request["workspace"]).resolve()
    workspace.mkdir(parents=True, exist_ok=True)
    (workspace / "screen.png").write_bytes(sanitized)
    image = {
        "file_name": "screen.png",
        "size_bytes": len(sanitized),
        "sha256": checksum,
        "width": display["width"],
        "height": display["height"],
    }
    result = {
        "session": device.session,
        "runtime": after,
        "controls": controls,
        "screenshot": image,
        "sensitive_regions": masks,
    }
    return result
