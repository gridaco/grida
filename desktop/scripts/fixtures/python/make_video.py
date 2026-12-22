"""Build a fresh, editable two-shot Film project using only local tools."""

import csv
import json
import os
import shutil
import sys
from importlib.metadata import version
from pathlib import Path

import nothing
from grida import fx
from nothing.timeline import Timeline
from PIL import Image

assert sys.implementation.name == "cpython"
versions = {
    "python": sys.version.split()[0],
    "libnothing": version("libnothing"),
    "grida": version("grida"),
    "pillow": version("pillow"),
}
print(json.dumps(versions))
assert Path(os.environ["GRIDA_FX_PYTHON"]).samefile(sys.executable)
assert Path(os.environ["GRIDA_FX_BIN"]).samefile(shutil.which("grida-fx"))

out = Path(sys.argv[1])
out.mkdir()
film = Timeline(160, 90, fps=24)
with open("products.csv", newline="", encoding="utf-8") as products:
    for index, (title, color) in enumerate(csv.reader(products)):
        source = f"product-{index}.png"
        photo = Image.new("RGBA", (64, 48), color)
        photo.save(source)

        result = fx.run("resize.yaml", inputs={"photo": source})
        assert result.ok, result.failures
        result.outputs["photo"].copy_to(out / source)
        with Image.open(out / source) as resized:
            assert resized.size == (32, 24)
            assert resized.getpixel((16, 12)) == photo.getpixel((32, 24))

        scene = nothing.Scene(160, 90, fps=24, background="#000000FF")
        scene.rect(at=(80, 28), width=32, height=24, fill=nothing.paint.image(source))
        scene.text(title, at=(80, 70), anchor="middle", font="Arial", size=18, fill="white")
        name = f"shot-{index}.nothing"
        (out / name).write_bytes(scene.freeze().ncf())
        film.place(name, start=index * 24, duration=24)

(out / "composition.timeline").write_bytes(film.index())
