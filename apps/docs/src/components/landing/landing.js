const select = (selector) => document.querySelector(selector);
const signup = select(".signup form");
const email = select("#cloud-email");
const statusLine = select(".signup [role=status]");
const inline = select("#cloud .wrap");
const panel = select(".signup");
const dialog = select(".beta-dialog");

signup.hidden = false;

const variant = select(".station") ? "alternate" : "home";
let spot = "lead";

dialog.querySelector(".dismiss").onclick = () => dialog.close();

dialog.addEventListener("click", (event) => {
  if (event.target !== dialog) return;
  const box = dialog.getBoundingClientRect();

  if (
    event.clientX < box.left ||
    event.clientX > box.right ||
    event.clientY < box.top ||
    event.clientY > box.bottom
  )
    dialog.close();
});

dialog.addEventListener("close", () => {
  inline.append(panel);
  spot = "lead";
});

document.querySelectorAll("[data-cloud]").forEach((link) => {
  link.href = "#cloud";
  link.addEventListener("click", (event) => {
    spot = link.dataset.cloud;

    if (spot === "nav" && dialog.showModal) {
      event.preventDefault();
      // Reuse the form so drafts and signup confirmations survive closing the dialog.
      dialog.append(panel);
      dialog.showModal();
    }

    (signup.hidden ? statusLine : email).focus({ preventScroll: true });
  });
});

signup.addEventListener("submit", async (event) => {
  event.preventDefault();
  const submit = signup.querySelector("button");

  if (submit.disabled) return;
  submit.disabled = true;
  statusLine.textContent = "Signing up…";
  const query = new URLSearchParams(location.search);
  const tags = [query.get("utm_source"), query.get("utm_campaign")].filter(Boolean).join(" ");

  try {
    const response = await fetch("https://beachsidecompute.com/api/beta-signup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: email.value.trim(),
        source: `beachside.run ${variant} ${spot} ${tags}`.trim().slice(0, 200),
        website: signup.elements.namedItem("website").value,
      }),
    });

    const data = await response.json().catch(() => ({}));

    if (response.ok && data.ok === true) {
      signup.hidden = true;
      statusLine.textContent =
        "Thanks for signing up! We’ll email you about Beachside Cloud beta access.";

      if (dialog.open || signup.contains(document.activeElement)) statusLine.focus();
    } else if (response.status === 429) {
      statusLine.textContent = "Too many signups. Please try again in a minute.";
    } else {
      statusLine.textContent = data.message || "We couldn’t save your signup. Please try again.";
    }
  } catch {
    statusLine.textContent = "We couldn’t reach Beachside Cloud. Please try again.";
  } finally {
    submit.disabled = false;
  }
});

const adapters = [
  { name: "boxd", options: "apiKey, org" },
  { name: "Freestyle", options: "apiKey" },
  { name: "Archil", options: 'apiKey, region: <i>"aws-us-east-1"</i>' },
];

function showAdapter({ name, options }) {
  const id = name.toLowerCase();
  const key = id.toUpperCase() + "_API_KEY";
  const needsOrg = id === "boxd";
  document
    .querySelectorAll(".sdk-tabs button")
    .forEach((button) => button.setAttribute("aria-pressed", String(button.textContent === name)));
  select(".sdk-install code").textContent = `npm install beachside @beachside/${id}`;
  select(".run-note").innerHTML =
    `Set <code>${key}</code>${needsOrg ? " and <code>BOXD_ORG</code>" : ""} in your shell. Save the example as <code>hello.ts</code> and run <code>bun hello.ts</code>.`;
  select(".sdk pre").innerHTML = `<em>import</em> { Beachside } <em>from</em> <i>"beachside"</i>;
<em>import</em> { ${id} } <em>from</em> <i>"@beachside/${id}"</i>;

<em>const</em> apiKey = process.env.${key};
${needsOrg ? "<em>const</em> org = process.env.BOXD_ORG;" : ""}
<em>if</em> (!apiKey${needsOrg ? " || !org" : ""}) {
  <em>throw new</em> Error(<i>"Set ${key}${needsOrg ? " and BOXD_ORG" : ""}"</i>);
}

<em>const</em> client = <em>await</em> Beachside.<strong>connect</strong>(
  <strong>${id}</strong>({ ${options} })
);

<em>try</em> {
  <em>await</em> client.sandboxes.<strong>with</strong>({}, <em>async</em> (box) =&gt; {
    <em>const</em> run = <em>await</em> box.<strong>exec</strong>([<i>"printf"</i>, <i>"Hello!"</i>]);
    console.<strong>log</strong>(run.<strong>stdoutText</strong>());
  });
} <em>finally</em> {
  <em>await</em> client.<strong>close</strong>();
}`;
  select(".sdk-install button").setAttribute("aria-label", "Copy install command for " + name);
  copyButton(select(".sdk-install button"), select(".sdk-install code").textContent);
  copyButton(select(".sdk .bar button"), select(".sdk pre").textContent);
  select(".sdk .bar button").setAttribute("aria-label", "Copy hello.ts for " + name);
}

const copyIcon =
  '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><rect x="8" y="8" width="12" height="13" rx="2"/><path d="M15 5V4a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h1"/></svg>';

function copyButton(button, content) {
  if (!button.hasAttribute("aria-label")) button.setAttribute("aria-label", "Copy " + content);
  button.innerHTML = copyIcon;
  button.onclick = async () => {
    try {
      await navigator.clipboard.writeText(content);
      button.textContent = "✓";
      setTimeout(() => (button.innerHTML = copyIcon), 1500);
    } catch {
      window.prompt("Copy to clipboard", content);
    }
  };
}

copyButton(select(".install"), select(".install").dataset.command);

for (const adapter of adapters) {
  const button = document.createElement("button");
  button.dataset.provider = adapter.name.toLowerCase();
  button.textContent = adapter.name;
  button.onclick = () => showAdapter(adapter);
  select(".sdk-tabs").append(button);
}

showAdapter(adapters[0]);

const turns = document.querySelectorAll(".turn");
const details = document.querySelectorAll(".session details");
const choices = document.querySelectorAll(".choices button");

choices.forEach((button, index) => {
  const turn = turns[index];
  copyButton(turn.querySelector(".copy-request"), turn.querySelector(".request").textContent);
  const shell = details[index].querySelector(".copy-shell");

  if (shell) copyButton(shell, details[index].querySelector("pre").textContent);
  button.onclick = () => {
    select(".demo-provider").textContent = turn.dataset.providerName;
    choices.forEach((choice, i) => {
      choice.setAttribute("aria-pressed", String(index === i));
      turns[i].inert = i !== index;
      details[i].open = false;
      details[i].hidden = i !== index;
    });
  };
});

const install = select(".install").dataset.command;
const prompt = select(".snippet").textContent;
const modes = document.querySelectorAll(".setup .modes button");

function setup(terminal) {
  const content = terminal ? `${install}\nbeachside skill setup\nbeachside init` : prompt;
  modes.forEach((button, i) =>
    button.setAttribute("aria-pressed", String(Boolean(i) === terminal)),
  );
  select(".snippet").textContent = content;
  select(".snippet").classList.toggle("commands", terminal);
  const button = select(".copy-setup");
  button.dataset.label = terminal ? "Copy commands" : "Copy prompt";
  copyButton(button, content);
  button.setAttribute("aria-label", button.dataset.label);
}

modes.forEach((button, i) => (button.onclick = () => setup(Boolean(i))));

setup(false);
