using view = new Bun.WebView();

async function render(icon: string, pixels: number, output: string) {
  const svg = await Bun.file(`assets/${icon}.svg`).bytes();
  const src = `data:image/svg+xml;base64,${svg.toBase64()}`;
  await view.navigate(
    `data:text/html,<img src="${src}"><canvas width="${pixels}" height="${pixels}"></canvas>`,
  );
  const png = await view.evaluate<string>(`(() => {
    const canvas = document.querySelector("canvas");
    canvas.getContext("2d").drawImage(document.images[0], 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL().split(",")[1];
  })()`);
  await Bun.write(output, Buffer.from(png, "base64"));
}

for (const size of [16, 32, 128, 256, 512]) {
  const base = `assets/icon.iconset/icon_${size}x${size}`;
  await render("primary", size, `${base}.png`);
  await render("primary", size * 2, `${base}@2x.png`);
}
for (const icon of ["secondary", "tertiary"]) {
  await render(icon, 1024, `assets/${icon}.png`);
}
await render("primary", 256, "editors/vscode/icon.png");
