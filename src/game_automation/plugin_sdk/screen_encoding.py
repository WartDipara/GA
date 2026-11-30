"""Encode only visible RGB pixels so PNG metadata cannot enter screenshot evidence."""

import io


def screen_png(image):
    pixels = image.convert("RGB")
    pixels.info.clear()
    output = io.BytesIO()
    pixels.save(output, format="PNG")
    return output.getvalue()
