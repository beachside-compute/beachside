const shoreCanvas = document.querySelector("canvas");
const coast = shoreCanvas.closest(".coast");
const still = matchMedia("(prefers-reduced-motion: reduce)");

function reflectSun() {
  const rect = coast.getBoundingClientRect();
  const progress = Math.min(1, scrollY / Math.max(1, rect.top + scrollY + rect.height * 0.69));
  const brightness = still.matches ? 0 : Math.sin(progress * Math.PI);
  coast.style.setProperty("--travel", progress.toFixed(3));
  coast.style.setProperty("--glint", brightness.toFixed(3));
  coast.style.setProperty("--ripple", (progress * 12).toFixed(2) + "%");
}

if (coast) {
  coast.insertAdjacentHTML(
    "beforeend",
    '<div class="sun-flare"><span></span><span></span><span></span></div>',
  );
  let frame;

  function scheduleReflection() {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = null;
      reflectSun();
    });
  }

  window.addEventListener("scroll", scheduleReflection, { passive: true });
  window.addEventListener("resize", scheduleReflection);
  still.addEventListener("change", scheduleReflection);
  document.fonts.ready.then(scheduleReflection);
}

// Paint on a low-resolution grid so palms and reflections keep their pixel edges.
function drawShore() {
  const canvas = shoreCanvas;
  const dark = document.documentElement.dataset.theme === "dark";
  const small = matchMedia("(max-width:640px)").matches;
  const w = (canvas.width = small ? 300 : 520);
  const h = canvas.height;
  const water = 98;
  const x = w / 2;
  const ctx = canvas.getContext("2d");
  let seed = 126;

  function random(n) {
    seed = (seed * 16807) % 2147483647;

    return Math.floor((n * seed) / 2147483647);
  }

  function rect(a, b, width, height, color) {
    ctx.fillStyle = color;
    ctx.fillRect(Math.round(a), Math.round(b), Math.round(width), Math.round(height));
  }

  function gradient(start, end, colors) {
    const fill = ctx.createLinearGradient(0, start, 0, end);
    colors.forEach((color, i) => fill.addColorStop(i / (colors.length - 1), color));
    rect(0, start, w, end - start, fill);
  }

  const ink = dark ? "#0f1528" : "#1b1f3b";
  gradient(
    38,
    water,
    dark ? [ink, "#453778", "#9560b0", "#ff8290"] : ["#fbf4ea", "#ffe7cd", "#ffba9f"],
  );
  coast?.querySelectorAll(".twinkle").forEach((star) => star.remove());

  // Daylight glints sit between the shoreline, wake and sun's reflection.
  const points = !dark
    ? [
        [x - 37, 116],
        [x + 24, 130],
        [x - 71, 107],
        [x + 51, 112],
        [x - 16, 135],
        [x + 11, 104],
        ...(small
          ? []
          : [
              [x + 114, 120],
              [x - 105, 125],
              [x + 65, 134],
              [x - 58, 128],
            ]),
      ]
    : small
      ? [
          [40, 33],
          [92, 46],
          [228, 38],
          [169, 32],
        ]
      : [
          [56, 13],
          [151, 47],
          [359, 38],
          [451, 9],
          [238, 39],
          [106, 29],
          [408, 28],
        ];

  points.forEach(([a, b], index) => {
    if (dark) rect(a, b, 1, 1, "#ffedda99");

    if (!coast) return;
    const star = document.createElement("span");
    star.className = dark ? "twinkle" : "twinkle shimmer";
    star.style.left = ((a + 0.5) / w) * 100 + "%";
    star.style.top = ((b + 0.5) / h) * 100 + "%";
    star.style.width = (dark ? 500 : 700) / w + "%";
    star.style.animationDelay = -(index * 2.37 + 0.45) + "s";
    star.style.animationDuration = (dark ? 6.4 : 4.9) + (index % 4) * 0.73 + "s";
    coast.append(star);
  });

  if (dark) {
    for (let j = 0; j < 160; j++) {
      const a = random(w),
        b = random(75);

      if (b < 30 && Math.abs(a - x) < 125) continue;
      rect(a, b, 1, 1, "#ffedda");

      if (j % 14 === 0) {
        rect(a - 1, b, 3, 1, "#ffdabc");
        rect(a, b - 1, 1, 3, "#ffdabc");
      }
    }
  }

  const radius = 43;

  for (let j = -radius; j < 2; j++) {
    const span = Math.round(Math.sqrt(radius ** 2 - j ** 2));

    if (j > -radius * 0.55 && j % 6 === 0) continue;
    rect(
      x - span,
      water + j,
      span * 2,
      1,
      dark ? "#ffe4ae" : j < -24 ? "#ff7a59" : j < -12 ? "#ff647c" : j < -6 ? "#ef4f91" : "#bd63bd",
    );
  }

  function cloud(a, b, size) {
    for (let j = 0; j < 16; j++) {
      const offset = random(size);
      const height = random(4) + Math.sin((offset / size) * Math.PI) * size * 0.16;
      rect(a + offset, b - height, random(10) + 4, height, dark ? "#82579f" : "#ffccb4");
      rect(a + offset, b - height, 9, 2, dark ? "#e48bb2" : "#fff9ec");
    }

    rect(a - 5, b, size + 22, 2, dark ? "#bd76ab" : "#ffbfa9");
    rect(a + 8, b + 4, size * 0.6, 1, dark ? "#eb9cb0" : "#fff4d9");
  }

  cloud(12, water - 33, 41);
  cloud(w - 75, water - 25, 52);

  if (w > 320) {
    cloud(114, 78, 51);
    cloud(w - 180, 63, 36);
    cloud(w - 146, 85, 44);
  }

  // Distant waterfront and lit windows.
  for (let j = 0; j < w; j += 3 + random(4)) {
    const scale = Math.max(0, 1 - Math.abs(j - w * 0.74) / (w * 0.16));
    const height = 2 + random(5) + scale * random(23);
    const color = dark ? "#423769" : "#b387be";

    if (Math.abs(j - x) < radius + 12) continue;
    rect(j, water - height, 7, height + 1, color);

    if (random(4) === 0) rect(j + 2, water - height - 4, 1, 5, color);

    for (let k = 3; k < height; k += 3) rect(j + random(4), water - k, 2, 1, "#ffc396");
  }

  gradient(water, h, dark ? ["#8873cb", "#434387", "#242956"] : ["#7ce0d1", "#1fb5a8", "#14788d"]);

  for (let j = 0; j < w * 1.3; j++) {
    const y = random(h - water);
    rect(random(w), water + y, random(9) + 1, 1, j % 2 ? "#fff6ce70" : "#1d367a40");
  }

  for (let j = 0; j < 100; j++) {
    const y = random(h - water);
    const spread = radius * (1 - (y / h) * 2) + 2;
    rect(
      x + random(spread * 2) - spread - 4,
      water + y,
      random(13) + 2,
      1,
      j % 3 ? "#ffd59f" : "#ff8496",
    );
  }

  for (let j = 0; j < 3; j++) {
    const a = x - radius - 18 - j * 8,
      b = water - radius + 7 + Math.abs(1 - j) * 4;

    rect(a, b, 2, 1, ink);
    rect(a + 2, b + 1, 2, 1, ink);
    rect(a + 4, b, 2, 1, ink);
  }

  function boat(a, b) {
    for (let j = 0; j < 15; j++) {
      rect(a - j * 0.52, b + j, Math.ceil(j * 0.52), 1, "#fff8df");
      rect(a + 2, b + j + 3, Math.floor(j * 0.36), 1, "#ff795e");
    }

    rect(a, b, 1, 18, ink);
    rect(a - 9, b + 17, 20, 1, ink);
    rect(a - 7, b + 18, 16, 2, ink);
    rect(a - 5, b + 21, 11, 1, "#fff1c2");
  }

  boat(x + (small ? 68 : 92), water - 10);

  function palm(a, b, size, dir) {
    function pixel(u, v, r, c = ink) {
      rect(a + dir * u * size, b + v * size, Math.max(1, r * size), Math.max(1, r * size), c);
    }

    for (let j = 0; j < 87; j++) pixel(-0.004 * j * j, j, 3 + j * 0.055);

    for (const [length, rise, drop] of [
      [39, 27, 14],
      [-42, 20, 15],
      [35, 8, 26],
      [-35, 3, 25],
      [17, 1, 34],
      [-22, 42, -11],
      [22, 38, -16],
      [-21, 7, 36],
    ]) {
      for (let j = 0; j < 60; j++) {
        const t = j / 60,
          u = t * length,
          v = drop * t - rise * 4 * t * (1 - t) * 0.55;

        const thick = 1 + Math.sin(t * Math.PI) * 4;
        pixel(u, v, thick);
        const tip = (random(6) + 4) * Math.sin(t * Math.PI);

        for (let k = 1; k < tip; k++) pixel(u - k * Math.sign(length) * 0.35, v + k, 2);
      }
    }
  }

  for (const side of [0, 1]) {
    ctx.save();

    if (side) {
      ctx.translate(w, 0);
      ctx.scale(-1, 1);
    }

    const edge = small ? 66 : 123;

    for (let j = 0; j < edge; j++) {
      const top = h - (1 - j / edge) * 39 - random(3);
      rect(j, top, 1, h - top, ink);

      if (j < edge * 0.75) rect(j, top - random(7), 3, 10, ink);
    }

    const scale = small ? 0.89 : 1.09;
    palm(edge * (side ? 0.39 : 0.53), h - (side ? 79 : 86) * scale, scale, 1);
    palm(edge * 0.1, h - 64 * scale, scale * 0.76, -1);
    palm(edge * 0.72, h - 45 * scale, scale * 0.5, 1);
    ctx.restore();
  }
}

new MutationObserver(drawShore).observe(document.documentElement, {
  attributes: true,
  attributeFilter: ["data-theme"],
});

matchMedia("(max-width:640px)").addEventListener("change", drawShore);

drawShore();
