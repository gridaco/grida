"""Inspect the two rendered product shots after the cut."""

from PIL import Image

with Image.open("frames/000-f0000.png") as first, Image.open("frames/001-f0024.png") as second:
    assert first.size == second.size == (160, 90)
    assert first.getpixel((80, 28)) == (255, 0, 0, 255)
    red, green, blue, alpha = second.getpixel((80, 28))
    # The second shot composites a translucent green swatch on black.
    assert red == blue == 0 and 0 < green < 255 and alpha == 255
    for shot in (first, second):
        # Light text occupies the area below each product.
        assert shot.crop((0, 48, 160, 90)).getchannel("R").getextrema()[1] > 0
