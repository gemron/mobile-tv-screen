'use strict';

const fs = require('node:fs');
const path = require('node:path');

// Columns of the linear BT.709 RGB -> XYZ matrix, D65 white, Y = 1.
const BT709 = [
  [0.41239080, 0.21263901, 0.01933082],
  [0.35758434, 0.71516868, 0.11919478],
  [0.18048079, 0.07219232, 0.95053215],
];

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = ([x, y, z], [a, b, c]) => [y * c - z * b, z * a - x * c, x * b - y * a];

function outputMatrix(xy) {
  if (!Array.isArray(xy) || xy.length !== 8 ||
      !xy.every(v => Number.isInteger(v) && v > 0 && v < 1024)) return null;
  const [red, green, blue, white] = [0, 2, 4, 6].map(i => {
    const x = xy[i] / 1024, y = xy[i + 1] / 1024;
    return [x, y, 1 - x - y];
  });
  // Allow a little rounding near the spectral boundary. Ignore unusual white
  // points or malformed / degenerate primaries instead of amplifying a cast.
  if ([red, green, blue].some(v => v[2] < -0.002) ||
      Math.abs(white[0] - 0.3127) > 0.02 || Math.abs(white[1] - 0.329) > 0.02) return null;
  const axes = [cross(green, blue), cross(blue, red), cross(red, green)];
  if (dot(axes[0], red) < 0.05) return null;
  // Each row of the inverse primary matrix is a cross product, normalized
  // so the panel's own white (XYZ with Y = 1) maps to unit drive.
  const rows = axes.map(axis => BT709.map(primary => dot(axis, primary) * white[1] / dot(axis, white)));
  if (rows.some((row, i) => row[i] < 0.5 || row[i] > 1.5 ||
      row.some(x => !Number.isFinite(x) || x < -0.4) || Math.abs(dot(row, [1, 1, 1]) - 1) > 0.2)) return null;
  const peak = Math.max(...rows.map(row => dot(row, [1, 1, 1])));
  return rows.map(row => row.map(x => x / peak));
}

function displayShader(dir, xy) {
  const rows = outputMatrix(xy);
  if (!rows) return '';
  // GLSL matrices are column-major. OUTPUT runs after mpv's source decoding,
  // tone mapping and scaling, before final output dithering.
  const columns = [0, 1, 2].map(i => rows.map(row => row[i].toFixed(9)).join(', '));
  const shader = `//!HOOK OUTPUT
//!BIND HOOKED
//!DESC MobileTV BT.709 D65 display correction
vec4 hook() {
    vec4 c = HOOKED_tex(HOOKED_pos);
    const mat3 to_panel = mat3(${columns.join(',\n                               ')});
    vec3 rgb = pow(clamp(c.rgb, 0.0, 1.0), vec3(2.2));
    c.rgb = pow(clamp(to_panel * rgb, 0.0, 1.0), vec3(1.0 / 2.2));
    return c;
}
`;
  const file = path.join(dir, 'sdr-' + xy.join('-') + '.glsl');
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== shader) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, shader);
  }
  return file;
}

const COLOR_PROPS = ['display-names', 'video-target-params/primaries', 'video-target-params/gamma'];
const DETAIL_SHADER = path.join(__dirname, 'detail.glsl');

class DisplayColor {
  constructor(dir, readColors, setShaders) {
    this.dir = dir;
    this.readColors = readColors;
    this.setShaders = setShaders;
    this.props = {};
    this.detail = false;
    this.revision = 0;
    this.reset();
  }

  reset() {
    clearTimeout(this.timer);
    this.revision++;
    this.loaded = false;
    this.profile = '';
    this.applied = ''; // file-local-options are reset by mpv at end-file.
  }

  onEvent(msg) {
    if (msg.event === 'start-file' || msg.event === 'end-file') this.reset();
    if (msg.event === 'file-loaded') {
      this.loaded = true;
      this.refresh();
    }
    if (msg.event === 'property-change' && COLOR_PROPS.includes(msg.name)) {
      this.props[msg.name] = msg.data;
      this.refresh();
      return true;
    }
    return false;
  }

  refresh() {
    if (!this.loaded) return;
    clearTimeout(this.timer);
    const revision = ++this.revision;
    this.timer = setTimeout(() => this.apply(revision), 30);
  }

  async apply(revision) {
    const display = this.props['display-names']?.[0];
    let file = '';
    if (this.readColors && display && this.props['video-target-params/primaries'] === 'bt.709' &&
        this.props['video-target-params/gamma'] === 'bt.1886') {
      try {
        const colors = await this.readColors();
        if (revision !== this.revision) return;
        file = displayShader(this.dir, colors?.[display]);
      } catch { /* Missing or older helper, or unwritable cache: use mpv output. */ }
    }
    if (revision !== this.revision) return;
    this.profile = file;
    return this.syncShaders();
  }

  async setDetail(enabled) {
    if (!this.loaded || (enabled && !fs.existsSync(DETAIL_SHADER))) return false;
    const previous = this.detail;
    this.detail = enabled;
    if (await this.syncShaders()) return true;
    this.detail = previous;
    return false;
  }

  // Both effects share a file-local list. Changing displays must preserve
  // the user's choice, and changing detail must preserve display correction.
  async syncShaders() {
    const shaders = [this.detail && DETAIL_SHADER, this.profile].filter(Boolean);
    const key = shaders.join('\n');
    if (key === this.applied) return true;
    this.applied = key;
    try {
      const result = await this.setShaders(shaders);
      if (result?.error && result.error !== 'success') throw new Error(result.error);
      return true;
    } catch (err) {
      if (this.applied === key) this.applied = null; // retry on next refresh
      console.warn('[mpv] video filter unavailable:', err.message);
      return false;
    }
  }
}

module.exports = { COLOR_PROPS, DisplayColor, outputMatrix };
