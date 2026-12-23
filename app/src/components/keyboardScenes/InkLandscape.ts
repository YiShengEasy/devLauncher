// An original brushed landscape. Paint the mountains once per size, then animate
// only the mist, birds, boat and water. Coordinates follow a 1100 x 540 plate.
type Brush = CanvasRenderingContext2D;
const { sin, PI } = Math;

function ellipse(c: Brush, x: number, y: number, rx: number, ry: number, color: string) {
  c.fillStyle = color;
  c.beginPath();
  c.ellipse(x, y, rx, ry, 0, 0, 2 * PI);
  c.fill();
}

function stroke(c: Brush, d: string, width: number, color: string) {
  c.strokeStyle = color;
  c.lineWidth = width;
  c.stroke(new Path2D(d));
}

function paint(c: Brush, light: boolean) {
  let seed = 42;
  const rnd = () => ((seed = (1664525 * seed + 1013904223) >>> 0) / 4294967296);
  const grain = Array.from({ length: 4096 }, () => rnd() - .5);
  function noise(t: number) {
    const i = Math.floor(t), f = t - i;
    return grain[i & 4095] + (grain[(i + 1) & 4095] - grain[i & 4095]) * f * f * (3 - 2 * f);
  }
  const paper = light ? "#f7f6ef" : "#27333f";
  const ink = light ? "#142f3a" : "#e2efff";
  const sky = c.createLinearGradient(0,0,0,540);
  sky.addColorStop(0, light ? "#e8ecec" : "#1f2733");
  sky.addColorStop(.49, paper);
  sky.addColorStop(.86, light ? "#eff3ee" : "#324653");
  sky.addColorStop(1, light ? "#d5dfe0" : "#202b38");
  c.fillStyle = sky;
  c.fillRect(0,0,1100,540);
  ellipse(c,758,99,36,36,light ? "#ce5742" : "#eec591");
  for (let i = 0; i < 35; i++) {
    const y = 106 + rnd()*28;
    ellipse(c, 722+rnd()*80, y, 4+rnd()*74, .4+rnd()*2, paper+"35");
  }
  function pine(x: number, y: number, height: number) {
    c.save();
    c.translate(x,y);
    c.scale(height/70,height/70);
    c.rotate(rnd()*.32-.16);
    stroke(c,"M0 1 Q-5 -18 0 -34 T-2 -67",2,ink);
    for (let j=0;j<10;j++) {
      const cy=-65+j*5, dir=j%2 ? 1 : -1;
      const tx=dir*(3+j*1.8+rnd()*5);
      stroke(c,`M0 ${cy+3} Q${tx*.4} ${cy-4} ${tx} ${cy-2}`,1.6,ink);
      for(let k=0;k<30;k++){
        const v=rnd()-.5;
        ellipse(c, tx+v*(11+j),cy-3-rnd()*5+v*v*15,.6+rnd()*2.4,.6+rnd()*1.1,ink+"ce");
      }
    }
    c.restore();
  }

  // Each wash has a different broken contour, a pale foot, and dry vertical strokes.
  function range(points: number[][], floor: number, strength: number, detail: number) {
    const offset=rnd()*1000;
    const crest:number[]=[];
    let j=1;
    for(let x=0;x<=1100;x++) {
      while(x>points[j][0]) j++;
      const [ax,ay]=points[j-1], [bx,by]=points[j];
      const f=(x-ax)/(bx-ax);
      const z=ay+(by-ay)*(f*.58+.42*f*f*(3-2*f));
      const jag=35*noise(offset+x/31)+16*noise(offset+x/10)+7*noise(offset+x/3)+3*rnd();
      crest.push(z+detail*jag*Math.min(1,Math.max(0,(floor-z)/64)));
    }
    c.save();
    c.globalAlpha=strength;
    c.beginPath();
    c.moveTo(0,floor);
    crest.forEach((y,x)=>c.lineTo(x,y));
    c.lineTo(1100,floor);
    c.closePath();
    const top=Math.min(...crest);
    const wash=c.createLinearGradient(0,top,0,floor);
    wash.addColorStop(0,ink);
    wash.addColorStop(.48,light?"#50717a":"#99b2c6");
    wash.addColorStop(1,paper+"00");
    c.fillStyle=wash;
    c.fill();
    c.save();
    c.clip();
    for(let x=0;x<1100;x+=1) {
      const y=crest[x], depth=floor-y;
      if(depth<=0) continue;
      const side=crest[Math.max(0,x-9)]-y;
      const len=depth*(.15+rnd()*.57);
      const dx=(noise(x/37)*64-21)*detail*len/130;
      c.lineWidth=.4+rnd()*3.4;
      c.strokeStyle=side>0 ? paper+"24" : ink+"10";
      c.beginPath();
      c.moveTo(x,y-2);
      c.bezierCurveTo(x+dx*.18,y+len*.4,x+dx*.4+7,y+len*.57,x+dx,y+len);
      c.stroke();
    }
    c.restore();
    for(let x=0;x<1100;x+=1+rnd()*4) {
      const y=crest[Math.floor(x)];
      if(floor-y<35 || noise(x/22)<-.2) continue;
      ellipse(c,x,y-rnd()*2, .5+rnd()*2.3,.7+rnd()*2.6,ink+"c0");
      if(detail>.9 && rnd()<.16) pine(x,y+3,6+rnd()*16);
    }
    c.restore();
  }
  range([[0,193],[85,132],[180,191],[275,127],[341,206],[409,146],[463,171],[525,118],[622,220],[715,266],[839,199],[928,125],[1100,240]],340,.26,.84);
  range([[0,241],[130,172],[195,226],[260,200],[365,300],[472,239],[544,272],[598,242],[665,313],[799,213],[823,229],[921,157],[1000,245],[1100,181]],388,.40,.94);
  range([[0,216],[92,260],[154,134],[182,153],[219,97],[250,186],[275,175],[310,287],[353,221],[379,233],[401,305],[475,355],[590,402],[727,317],[777,335],[886,243],[926,354],[1038,245],[1100,218]],403,.65,1.14);
  range([[0,195],[46,236],[100,292],[135,254],[166,298],[200,320],[256,299],[310,377],[378,397],[470,427],[678,419],[755,359],[799,345],[854,365],[933,280],[963,246],[1005,169],[1042,198],[1100,136]],436,.84,1);
  range([[0,332],[36,350],[66,370],[144,403],[195,390],[251,438],[792,441],[916,391],[963,369],[1021,323],[1100,274]],447,.95,.64);
  // The last bend and a small pavilion amongst pines.
  range([[0,360],[43,394],[70,398],[110,428],[161,449],[755,457],[930,448],[996,407],[1022,392],[1100,346]],458,1,.48);
  for(const [x,y,h] of [[6,376,112],[29,388,78],[47,404,46],[65,407,35],[1086,371,127],[1068,390,82],[1059,404,54],[1009,418,47],[984,430,34],[968,442,22]]) pine(x,y,h);
  c.fillStyle=ink;
  c.fill(new Path2D("M1006 383 Q1021 387 1035 368 Q1048 387 1064 383 Q1053 390 1047 389 L1020 389 Q1013 389 1006 383 M1014 407 L1058 407 L1064 411 L1008 411Z"));
  for(const x of [1018,1023,1046,1051]) c.fillRect(x,387,2.4,20);
  c.fillRect(1018,400,34,1.3);
  ellipse(c,1028,395,2.6,4,"#cd4733");
  ellipse(c,1041,395,2.6,4,"#cd4733");
  for(let i=0;i<600;i++) {
    const x=rnd()*1100,y=436+rnd()*104;
    ellipse(c,x,y,rnd()*42,.18+rnd()*.55,rnd()<.45?paper+"b0":ink+"13");
  }
  // A fine, fixed paper tooth, so nothing flickers between frames.
  for(let i=0;i<58000;i++) {
    c.fillStyle=rnd()<.5 ? ink+"11" : paper+"44";
    c.fillRect(rnd()*1100,rnd()*540,.25+rnd()*1.6,.3+rnd()*.8);
  }
}

function boat(c: Brush, x: number, y: number, color: string, t: number) {
  c.save();
  c.translate(x,y);
  c.rotate(.019*sin(t*1.6));
  c.fillStyle=color;
  c.fill(new Path2D("M-39 -6 Q-19 0 38 -6 L28 1 Q5 4 -26 1 Z M-24 -5 Q-16 -28 8 -15 L14 -5 Z"));
  stroke(c,"M-25 -5 Q-17 -26 9 -14",1.3,color);
  stroke(c,"M-15 -6 L-10 -17 M-3 -5 L-1 -17",1.1,"#b8a581");
  stroke(c,"M16 -5 l2 -10 -1 -7 M17 -16 l8 3 M19 -12 l6 8",2.2,color);
  ellipse(c,17,-23,2.4,3,color);
  c.fill(new Path2D("M11 -24 L17 -29 L23 -24Z"));
  stroke(c,"M31 -26 L8 8",1.2,color);
  ellipse(c,13,-13,2.5,4,"#db4932");
  for(let i=0;i<7;i++) ellipse(c, 4*sin(t*2+i),4+i*1.7,28-i*3,.62,color+"53");
  c.restore();
}

export function createInkLandscape(light: boolean, scale: number) {
  const layer=document.createElement("canvas");
  layer.width=Math.round(1100*scale);
  layer.height=Math.round(540*scale);
  const base=layer.getContext("2d")!;
  base.scale(scale,scale);
  paint(base,light);
  const ink=light?"#1b343c":"#ddeaf5";
  const flock = Array.from({ length: 7 }, (_, i) => ({
    x: 555 - Math.ceil(i / 2) * 29, y: 147 + Math.ceil(i / 2) * (i % 2 ? 13 : -13),
  }));
  let previous = 0, facing = 1, drift = 0;
  return (c:Brush,w:number,h:number,t:number,target?: { x: number; y: number }) => {
    c.save();
    c.scale(w/1100,h/540);
    c.drawImage(layer,0,0,1100,540);
    drift += (((target ? target.x/w : .5) - .5) * 28 - drift) * (1 - Math.exp(-4 * (t - previous)));
    for(let i=0;i<13;i++) {
      c.save();
      c.translate(((i*319+320+t*(i%2?7:12))%1660)-280+drift,228+(i*83)%176+sin(i+t*.23)*6);
      c.scale(240+(i%3)*45,13+i%4*6);
      const g=c.createRadialGradient(0,0,0,0,0,1);
      g.addColorStop(0,light?"#ffffffb0":"#c5deec4c");
      g.addColorStop(1,light?"#ffffff00":"#d4e5f800");
      c.fillStyle=g;
      c.fillRect(-1,-1,2,2);
      c.restore();
    }
    const dt = Math.min(.1, t - previous);
    previous = t;
    const tx = target ? Math.max(60, Math.min(1040, target.x * 1100 / w)) : 555 + 406 * sin(t * .095);
    const ty = target ? Math.max(56, Math.min(502, target.y * 540 / h - 24)) : 147 + 59 * sin(t * .21);
    // The outer birds bank later, so the formation bends through a turn.
    const heading = Math.abs(tx - flock[0].x) > 15 ? Math.sign(tx - flock[0].x) : Math.sign(facing);
    facing += (heading - facing) * (1 - Math.exp(-dt * 5));
    for (const [i, bird] of flock.entries()) {
      const rank = Math.ceil(i / 2);
      const side = i % 2 ? 1 : -1;
      const ease = 1 - Math.exp(-dt * (target ? 5.8 : 2.7) / (1 + rank * .24));
      bird.x += (tx - rank * 29 * facing + sin(t * .94 + i) * 10 - bird.x) * ease;
      bird.y += (ty + rank * side * 13 + sin(t * 1.35 + i * .8) * 8 - bird.y) * ease;
      const wing = sin(t * 5.4 + i * 1.73) * 6 - 2;
      c.save();
      c.translate(bird.x, bird.y);
      c.rotate(-.16 * facing + .12 * sin(t + i));
      const size = 1.26 - rank * .1;
      c.scale(size, size);
      c.shadowBlur = 3;
      c.shadowColor = light ? "#ffffffc0" : "#14262ed0";
      c.fillStyle = light ? "#10212a" : "#fffdf0";
      c.fill(new Path2D(`M-12 ${wing} Q-6 ${wing-3} 0 -1 Q6 ${wing-4} 11 ${wing-1} Q5 ${wing-2} 0 2 Q-6 ${wing} -12 ${wing}Z`));
      ellipse(c, 0, 0, 1.4, 1.7, ink);
      c.restore();
    }
    const x=98+44*sin(t*.15);
    boat(c,x,464+sin(t*1.2)*1.5,ink,t);
    for(let i=0;i<32;i++){
      ellipse(c,758+23*sin(i*53)+3*sin(t+i),440+i*2.5,8+7*sin(t+i*7),.65,"#dc795544");
    }
    c.restore();
  };
}
