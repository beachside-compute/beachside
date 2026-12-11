const still = matchMedia("(prefers-reduced-motion: reduce)");

function playControl(button, name, refresh) {
  let paused = still.matches;

  function update() {
    button.setAttribute("aria-label", (paused ? "Play " : "Pause ") + name);
    button.title = button.getAttribute("aria-label");
    button.innerHTML = `<svg aria-hidden="true" width="18" height="18" viewBox="0 0 18 18" fill="currentColor"><path d="${paused ? "M4 2L16 9 4 16Z" : "M4 2H8V16H4ZM11 2H15V16H11Z"}"/></svg>`;
  }

  button.onclick = () => {
    paused = !paused;
    update();
    refresh();
  };

  still.addEventListener("change", () => {
    paused = still.matches;
    update();
    refresh();
  });
  update();

  return () => paused;
}

function monitorDemo(section) {
  const keys = [...section.querySelectorAll(".keyboard button:not(.play)")];
  const output = section.querySelector(".terminal");
  const machine = section.querySelector(".computer");

  let active = 0,
    timer,
    visible = true,
    step = 0,
    frames = [];

  const paused = playControl(section.querySelector(".play"), "terminal demo", render);

  // Each frame owns its dwell time. Pausing holds the cursor at the current character.
  function start(index) {
    active = index;
    keys.forEach((button, i) => button.setAttribute("aria-pressed", String(active === i)));
    const id = keys[index].textContent.toLowerCase();

    const commands = [
      ["beachside create --profile " + id + " \\\n    --name web", "web", "Creating sandbox", 1200],
      ["beachside exec web -- uname -s", "Linux", "Running command", 500],
      ["beachside rm web", "web", "Removing sandbox", 700],
    ];

    output.setAttribute(
      "aria-label",
      `CLI demo on ${id}. Create web, run uname -s, get Linux, then remove web.`,
    );
    frames = [];
    let history = "";
    const cursor = '<span class="cursor"></span>';

    for (const [cmd, result, status, wait] of commands) {
      const prompt = history + "<div><i>$</i> ";

      for (let n = 0; n <= cmd.length; n++) {
        const delay = n === cmd.length ? 280 : cmd[n] === "\n" ? 150 : 26 + ((n * 13) % 26);
        frames.push({ html: prompt + cmd.slice(0, n) + cursor + "</div>", delay });
      }

      history = prompt + cmd + "</div>";

      for (let i = 0; i < wait / 100; i++) {
        const spin = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"[i % 10];
        frames.push({
          html: history + `<div class="running">${spin} ${status}…</div>`,
          delay: 100,
          busy: true,
        });
      }

      history += `<div class="stdout">${result}</div>`;
      frames.push({ html: history, delay: result === "Linux" ? 1100 : 480 });
    }

    frames.push({ html: history + "<div><i>$</i> " + cursor + "</div>", delay: 3200 });
    step = paused() ? frames.length - 1 : 9;
    render();
  }

  function render() {
    clearTimeout(timer);

    if (section.hidden || !visible || document.hidden) return;
    const frame = frames[step];
    machine.classList.toggle("busy", Boolean(frame.busy));
    machine.classList.toggle("paused", paused());
    output.innerHTML = frame.html;

    if (!paused())
      timer = setTimeout(() => {
        if (++step === frames.length) start((active + 1) % keys.length);
        else render();
      }, frame.delay);
  }

  keys.forEach((key, index) => (key.onclick = () => start(index)));

  document.addEventListener("visibilitychange", render);
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    render();
  }).observe(section);
  start(0);
}

monitorDemo(document.querySelector(".station"));
