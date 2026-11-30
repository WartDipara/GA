"""Prepare and verify reviewed Android frames without writing unreviewed pixels."""

import io

from PIL import Image, ImageDraw

from game_automation.errors import ErrorCode, FrameworkError
from game_automation.plugin_sdk.screen_encoding import screen_png
from game_automation.utilities.values import digest


async def reviewed_frame(device, display, masks, approved):
    if not approved or display["display_id"] != 0:
        await reject_frame(device, "missing-review-or-unsupported-display")
    captured = await device.run("exec-out", "screencap", "-p", raw=True)
    with Image.open(io.BytesIO(captured["data"]), formats=("PNG",)) as source:
        if source.size != (display["width"], display["height"]):
            raise FrameworkError(ErrorCode.DEVICE_OBSERVATION_UNSTABLE)
        image = source.convert("RGB")
    draw = ImageDraw.Draw(image)
    for left, top, right, bottom in masks:
        if not (0 <= left < right <= image.width and 0 <= top < bottom <= image.height):
            await reject_frame(device, "invalid-privacy-mask")
        draw.rectangle((left, top, right - 1, bottom - 1), fill="black")
    # A clean OCR result cannot prove that a custom view contains no credentials.
    contents = screen_png(image)
    checksum = digest(contents)
    if checksum not in approved:
        await reject_frame(device, "frame-not-reviewed", transient=True)
    return contents, checksum


async def reject_frame(device, reason, *, transient=False):
    details = {"reason": reason, "retryable": transient}
    await device.commands.event("screen.privacy_blocked", details)
    raise FrameworkError(ErrorCode.SCREEN_PRIVACY_UNVERIFIED, retryable=transient)
