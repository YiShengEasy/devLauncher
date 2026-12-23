type Brush = CanvasRenderingContext2D;
const { random, sin, cos, PI } = Math;
const turn = PI * 2;

// Paint once per impact. Every translucent pass follows the same paper grain,
// but the pigments settle into slightly different creases along the edge.
function wash(ink: string) {
  const paper = document.createElement("canvas");
  paper.width = paper.height = 320;
  const c = paper.getContext("2d")!;
  c.translate(160, 160);
  c.scale(2, 2);
  c.fillStyle = c.strokeStyle = ink;
  const phases = Array.from({ length: 5 }, () => random() * turn);
  const edge = Array.from({ length: 320 }, (_, i) => {
    const a = turn * i / 320;
    const radius = 47 + 9 * sin(3*a + phases[0]) + 6 * sin(5*a + phases[1])
      + 4 * sin(11*a + phases[2]) + 3 * sin(23*a + phases[3]) + 2 * sin(41*a + phases[4]);
    return { x: cos(a), y: sin(a) * .87, radius: radius + 5 * (random() - .5) };
  });
  // Hairline capillaries break up the soft silhouette without a circular outline.
  c.beginPath();
  for (const { x, y, radius } of edge) {
    const start = radius * (.56 + random() * .26);
    const end = Math.min(78, start + random() * 20);
    c.moveTo(x * start, y * start);
    c.quadraticCurveTo(x * end + random() * 7 - 3, y * start, x * end, y * end);
  }
  c.lineWidth = .65;
  c.globalAlpha = .1;
  c.stroke();
  for (let pass = 0; pass < 17; pass++) {
    const f = pass / 16;
    const phase = random() * turn;
    c.globalAlpha = .032 + .09 * f;
    c.beginPath();
    edge.forEach(({ x, y, radius }, i) => {
      const lobe = 6 * sin(6 * turn * i / edge.length + phase);
      const r = Math.min(79, (radius + lobe + 9 * (random() - .5)) * (1 - .72 * f));
      c.lineTo(x * r, y * r);
    });
    c.fill();
  }
  return paper;
}

/** Draw one drop in CSS pixels. Age is elapsed time in seconds. */
export function createInkBloom(light: boolean) {
  const ink = light ? "#102a32" : "#d2e8ed";
  const stain = wash(ink);
  const angle = random() * turn;
  const flecks = Array.from({ length: 29 }, (_, i) => {
    const direction = i < 16 ? (random() - .5) * .85 : random() * turn;
    const distance = 28 + random() * (i < 16 ? 65 : 42);
    return {
      x: cos(direction) * distance, y: sin(direction) * distance,
      direction, size: .55 + random() ** 3 * 2.4, speed: 10 + random() * 12,
    };
  });
  return (c: Brush, x: number, y: number, age: number) => {
    if (age < 0 || age >= 1.6) return;
    const fade = Math.max(0, (age - .24) / 1.36);
    const spread = 1 - Math.exp(-4.2 * age);
    const radius = 15 + 56 * spread + 8 * age;
    c.save();
    c.translate(x, y);
    c.rotate(angle);
    c.globalAlpha *= (light ? .97 : .77) * (1 - fade) ** 2 * (1 + 2 * fade);
    c.drawImage(stain, -radius, -radius, radius * 2, radius * 2);
    // Dense wet center dissolves first, leaving a pale diffusing wash.
    const wet = 10 + 21 * spread;
    c.globalAlpha *= .84;
    c.fillStyle = ink;
    c.beginPath();
    for (const drop of flecks) {
      const travel = 1 - Math.exp(-age * drop.speed);
      const r = drop.size * (.6 + travel * .4);
      c.moveTo(drop.x * travel, drop.y * travel);
      c.ellipse(drop.x * travel, drop.y * travel, r * (2.3 - travel), r, drop.direction, 0, turn);
    }
    c.fill();
    c.globalAlpha *= Math.exp(-age * 3.7);
    c.drawImage(stain, -wet, -wet, wet * 2, wet * 2);
    c.restore();
  };
}
