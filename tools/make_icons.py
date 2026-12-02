"""Genera le icone dell'estensione (16/32/48/128) senza dipendenze esterne."""
from PIL import Image, ImageDraw

RED = (216, 30, 5, 255)
WHITE = (255, 255, 255, 255)
S = 512
SS = 4  # sovracampionamento


def draw(size: int) -> Image.Image:
    img = Image.new("RGBA", (S * SS, S * SS), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    pad = 0
    d.rounded_rectangle(
        [pad, pad, S * SS - pad, S * SS - pad],
        radius=int(112 * SS),
        fill=RED,
    )
    # spillo di localizzazione: cerchio + punta, foro rosso al centro
    cx, cy, r = 256 * SS, 208 * SS, 132 * SS
    d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=WHITE)
    d.polygon(
        [(cx - 108 * SS, cy + 74 * SS), (cx + 108 * SS, cy + 74 * SS), (cx, 444 * SS)],
        fill=WHITE,
    )
    hole = 56 * SS
    d.ellipse([cx - hole, cy - hole, cx + hole, cy + hole], fill=RED)
    img = img.resize((size, size), Image.LANCZOS)
    return img


if __name__ == "__main__":
    import pathlib

    out = pathlib.Path(__file__).resolve().parent.parent / "icons"
    out.mkdir(parents=True, exist_ok=True)
    for px in (16, 32, 48, 128):
        draw(px).save(out / f"icon{px}.png")
    print("icons ok:", sorted(p.name for p in out.glob("*.png")))
