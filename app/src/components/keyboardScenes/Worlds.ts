type Brush = CanvasRenderingContext2D;
const tau = Math.PI * 2;
const { sin, cos } = Math;

// Size the silhouettes from the width and reserve the middle of the plate for keys.
function layout(ctx: Brush, w: number, h: number, x: number, y: number) {
  const unit = Math.max(.1, Math.min(1.35, w / 860, h / 154));
  ctx.save();
  ctx.scale(unit, unit);
  ctx.lineCap = ctx.lineJoin = "round";
  return {
    width: w / unit, height: h / unit,
    dx: (x / Math.max(1, w) - .5) * 2, dy: (y / Math.max(1, h) - .5) * 2,
  };
}

function disc(ctx: Brush, x: number, y: number, r: number, color: string | CanvasGradient) {
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, tau);
  ctx.fill();
}

function block(ctx: Brush, x: number, y: number, w: number, h: number, r: number, color: string) {
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
  ctx.fill();
}

function line(ctx: Brush, color: string, thickness: number) {
  ctx.strokeStyle = color;
  ctx.lineWidth = thickness;
  ctx.stroke();
}

function balloon(ctx: Brush, x: number, y: number, lean: number) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(lean);
  const cord = "#734146";
  ctx.beginPath();
  ctx.moveTo(-6, 10);
  ctx.lineTo(-3, 20);
  ctx.lineTo(3, 20);
  ctx.lineTo(6, 10);
  line(ctx, cord, 1);
  block(ctx, -3.5, 18, 7, 5, 1.5, cord);
  for (const width of [17, 11.5, 5]) {
    ctx.beginPath();
    ctx.moveTo(0, -16);
    for (const d of [-width, width]) {
      ctx.moveTo(0, -16);
      ctx.bezierCurveTo(d, -16, d, 0, d * .25, 13);
      ctx.lineTo(0, 13);
    }
    ctx.fillStyle = width === 11.5 ? "#fff1ca" : "#ed7256";
    ctx.fill();
  }
  block(ctx, -4.4, 12, 8.8, 2.5, 1, cord);
  ctx.restore();
}

function tram(ctx: Brush, x: number, y: number, light: boolean) {
  ctx.save();
  ctx.translate(x, y);
  const rail = light ? "#36445c" : "#a0bed5";
  ctx.beginPath();
  ctx.moveTo(-16, -18);
  ctx.lineTo(-8, -23);
  ctx.lineTo(-13, -27);
  line(ctx, rail, 1.5);
  for (const wheel of [-17, 17]) disc(ctx, wheel, -3, 3, "#303145");
  block(ctx, -25, -19, 50, 15, 4, "#dd5746");
  block(ctx, -22, -21, 44, 3, 1.5, rail);
  block(ctx, -25, -11, 50, 2, 1, "#ffd9a0");
  for (let i = -22; i <= 18; i += 8) block(ctx, i, -17, 6, 6, 1, "#fff1bf");
  disc(ctx, 24, -7, 1.5, "#fff7d4");
  ctx.restore();
}

export function drawTown(ctx: Brush, w: number, h: number, time: number, light: boolean, x: number, y: number): void {
  const { width, height, dx, dy } = layout(ctx, w, h, x, y);
  const ink = light ? "#445c7a" : "#87accc";
  const slate = light ? "#738ca2" : "#4c6581";
  const glow = light ? "#ffdf98" : "#ffc869";
  const horizon = height - 12;

  // Overlapping ridges and clouds move at different depths.
  for (let i = 0; i < 2; i++) {
    ctx.beginPath();
    ctx.moveTo(0, horizon);
    for (let u = 0; u <= width + 8; u += 8) {
      const s = u + 80 * i + dx * (4 + i * 4);
      ctx.lineTo(u, horizon - 62 + 20 * i + sin(s / 74) * 11 + sin(s / 150) * 14);
    }
    ctx.lineTo(width, horizon);
    ctx.fillStyle = i ? ink + "48" : slate + "38";
    ctx.fill();
  }
  for (let i = 0; i < 5; i++) {
    const cx = (width * (.11 + i * .2) + time * (2 + i % 3)) % (width + 124) - 62 - 4 * dx;
    const cy = 23 + 32 * (i % 2) - 3 * dy;
    ctx.beginPath();
    ctx.moveTo(cx - 26, cy);
    ctx.bezierCurveTo(cx - 23, cy - 8, cx - 17, cy - 8, cx - 12, cy - 7);
    ctx.bezierCurveTo(cx - 2, cy - 28, cx + 15, cy - 14, cx + 14, cy - 7);
    ctx.quadraticCurveTo(cx + 26, cy - 9, cx + 30, cy);
    ctx.fillStyle = ink + "55";
    ctx.fill();
  }
  balloon(ctx, width * .222 + sin(time * .22) * 32 + dx * 7, 27 + cos(time * .65) * 4 + dy * 4, sin(time) * .085);
  for (let i = 0; i < 3; i++) {
    const bx = width * .74 + 18 * i + sin(time * .28) * 27;
    const by = 18 + 10 * (i % 2) + cos(time * .7 + i) * 3;
    const flap = 3 + 2 * sin(time * 3 + i);
    ctx.beginPath();
    ctx.moveTo(bx - 6, by - flap);
    ctx.quadraticCurveTo(bx - 2, by - 2, bx, by);
    ctx.quadraticCurveTo(bx + 2, by - 2, bx + 6, by - flap);
    line(ctx, ink, 1.6);
  }

  // A quiet street of gabled houses. Keep the foot of the skyline low for status text.
  for (let i = 0, left = -8; left < width; i++, left += 33) {
    if (i % 4 === 2) {
      block(ctx, left + 12, horizon - 17, 3, 18, 1, ink);
      block(ctx, left + 6 + sin(time + i), horizon - 33, 15, 24, 8, slate);
      continue;
    }
    const wall = horizon - 16 - (i * 13 % 16);
    ctx.fillStyle = i % 2 ? slate : ink;
    ctx.fillRect(left, wall, 29, horizon - wall);
    ctx.fillRect(left + 20, wall - 10, 4, 10);
    ctx.beginPath();
    ctx.moveTo(left - 2, wall);
    ctx.lineTo(left + 14.5, wall - 11 - (i % 3) * 2);
    ctx.lineTo(left + 31, wall);
    ctx.fillStyle = i % 3 ? ink : "#c56e57";
    ctx.fill();
    for (let j = 0; j < 3; j++) {
      ctx.fillStyle = sin(time * .6 + i * 8 + j * 3) > -.23 ? glow : "#2c4367";
      ctx.fillRect(left + 4 + j * 8, wall + 4, 4, 6);
    }
  }
  ctx.fillStyle = ink + "99";
  ctx.fillRect(0, horizon, width, 2);
  ctx.fillRect(0, height - 6, width, 1);
  tram(ctx, (time * 29 + width * .39) % (width + 60) - 30, height - 6, light);
}
