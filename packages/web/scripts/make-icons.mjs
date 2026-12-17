// Renders the brand SVGs (docs/brand) into every raster icon the app ships:
// PWA icons, the favicon tile, the desktop installer icon (.png and .ico) and
// the monochrome tray marks. Run after changing the mark: `node scripts/make-icons.mjs`.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Resvg } from '@resvg/resvg-js';
import pngToIco from 'png-to-ico';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../..');
const brand = path.join(root, 'docs/brand');
const pub = path.join(root, 'packages/web/public');
const desktopBuild = path.join(root, 'packages/desktop/build');

const render = (svg, size) => new Resvg(svg, { fitTo: { mode: 'width', value: size } }).render().asPng();
const write = (file, buf) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buf);
  console.log('wrote', path.relative(root, file), `${buf.length} bytes`);
};

const tile = fs.readFileSync(path.join(brand, 'app-icon.svg'), 'utf8');
const mono = fs.readFileSync(path.join(brand, 'tray-mono.svg'), 'utf8');
const colored = (svg, color) => svg.replace('<svg ', `<svg color="${color}" `);

// Web / PWA
write(path.join(pub, 'icon-512.png'), render(tile, 512));
write(path.join(pub, 'icon-192.png'), render(tile, 192));
write(path.join(pub, 'apple-touch-icon.png'), render(tile, 180));
write(path.join(pub, 'icon.svg'), Buffer.from(tile));

// Desktop
write(path.join(desktopBuild, 'icon.png'), render(tile, 512));
const icoSizes = [256, 128, 64, 48, 32, 16].map(s => render(tile, s));
const ico = await pngToIco(icoSizes);
write(path.join(desktopBuild, 'icon.ico'), ico);
write(path.join(root, 'scripts/friday.ico'), ico);
write(path.join(desktopBuild, 'tray-light.png'), render(colored(mono, '#ffffff'), 32)); // for dark taskbars
write(path.join(desktopBuild, 'tray-dark.png'), render(colored(mono, '#1a2030'), 32)); // for light taskbars
write(path.join(desktopBuild, 'tray-light@2x.png'), render(colored(mono, '#ffffff'), 64));
write(path.join(desktopBuild, 'tray-dark@2x.png'), render(colored(mono, '#1a2030'), 64));
