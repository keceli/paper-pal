// The start screen (scripts/launcher.mjs): choose a document and the agent,
// then wait for Paper Pal to open it.

// The theme, before the first paint (same choice as the app's).
(function () {
  let choice = "system";
  try {
    choice = localStorage.getItem("paper-pal.theme") || "system";
  } catch {
    // No storage.
  }
  const dark = choice === "dark" || (choice !== "light" && window.matchMedia?.("(prefers-color-scheme: dark)").matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
})();

const startState = { info: null, selected: null, provider: null };

async function startApi(url, body) {
  const response = await fetch(url, body === undefined ? {} : {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Paper-Pal": "1" },
    body: JSON.stringify(body),
  });
  const value = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(value.error || `Request failed (${response.status})`);
  return value;
}

function startMessage(text, isError = false) {
  const element = document.querySelector("#start-message");
  element.textContent = text || "";
  element.classList.toggle("is-error", Boolean(isError));
}

function relativeTime(iso) {
  const days = Math.floor((Date.now() - Date.parse(iso)) / 86_400_000);
  if (!Number.isFinite(days) || days < 1) return "today";
  if (days === 1) return "yesterday";
  return days < 30 ? `${days} days ago` : new Date(iso).toLocaleDateString();
}

function renderRecent(recent) {
  const section = document.querySelector("#start-recent-section");
  const list = document.querySelector("#start-recent");
  section.hidden = !recent.length;
  list.replaceChildren(...recent.map((item) => {
    const row = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.disabled = !item.exists;
    const name = document.createElement("strong");
    name.textContent = item.name;
    const detail = document.createElement("span");
    detail.textContent = item.exists ? `${item.folder} · ${relativeTime(item.openedAt)}` : `${item.folder} · not found`;
    button.append(name, detail);
    button.addEventListener("click", () => void selectDocument(item.path));
    row.append(button);
    return row;
  }));
}

function renderProviders() {
  const container = document.querySelector("#start-providers");
  const providers = startState.info?.providers || [];
  container.replaceChildren(...providers.map((provider) => {
    const label = document.createElement("label");
    label.className = "start-provider";
    const input = document.createElement("input");
    input.type = "radio";
    input.name = "provider";
    input.value = provider.id;
    input.checked = provider.id === startState.provider;
    input.addEventListener("change", () => {
      startState.provider = provider.id;
      updateModelRow();
    });
    const text = document.createElement("span");
    const name = document.createElement("strong");
    name.textContent = provider.label;
    const status = document.createElement("small");
    status.textContent = provider.ready ? (provider.needsModel ? "Give the model id below" : "Ready") : provider.reason;
    status.className = provider.ready ? "is-ready" : "";
    text.append(name, status);
    label.append(input, text);
    return label;
  }));
  updateModelRow();
}

function updateModelRow() {
  const provider = (startState.info?.providers || []).find((item) => item.id === startState.provider);
  document.querySelector("#start-model-row").hidden = !provider?.needsModel;
}

async function selectDocument(documentPath) {
  startMessage("");
  try {
    const selected = await startApi("/api/start/inspect", { path: documentPath });
    startState.selected = selected;
    document.querySelector("#start-selected-name").textContent = selected.name;
    document.querySelector("#start-selected-folder").textContent = selected.folder;
    const note = document.querySelector("#start-selected-note");
    const notes = [];
    if (selected.configured) notes.push("This folder was set up before; it opens with its settings.");
    if (selected.otherDocuments) {
      notes.push(`This folder has ${selected.otherDocuments} other document${selected.otherDocuments === 1 ? "" : "s"}; they show up in Paper Pal's file list too. A folder of its own keeps that list short.`);
    }
    note.textContent = notes.join(" ");
    note.hidden = !notes.length;
    // The folder's agent, else the first one that is ready.
    const providers = startState.info?.providers || [];
    startState.provider = selected.provider || startState.provider || startState.info?.suggestedProvider || providers.find((item) => item.ready)?.id || providers[0]?.id || null;
    renderProviders();
    document.querySelector("#start-selected-section").hidden = false;
    document.querySelector("#start-open").focus();
  } catch (error) {
    startMessage(error.message, true);
  }
}

async function chooseDocument() {
  startMessage("Choose the document in the window that opened…");
  try {
    const result = await startApi("/api/start/choose", {});
    startMessage("");
    if (result.path) await selectDocument(result.path);
  } catch (error) {
    startMessage(error.message, true);
    document.querySelector("#start-path").focus();
  }
}

// Paper Pal starts on the same address once the start screen has stopped.
async function waitForPaperPal() {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 400));
    try {
      const health = await (await fetch("/api/health", { cache: "no-store" })).json();
      if (!health.startScreen) {
        window.location.replace("/");
        return;
      }
    } catch {
      // Between the two servers nothing answers; keep waiting.
    }
  }
  startMessage("Paper Pal did not come up. Check the terminal where it runs.", true);
}

async function openSelected() {
  if (!startState.selected) return;
  const button = document.querySelector("#start-open");
  button.disabled = true;
  startMessage(startState.selected.configured ? "Opening…" : "Setting up the folder…");
  try {
    await startApi("/api/start/open", {
      path: startState.selected.path,
      provider: startState.provider,
      model: document.querySelector("#start-model").value,
    });
    startMessage("Opening…");
    await waitForPaperPal();
  } catch (error) {
    button.disabled = false;
    startMessage(error.message, true);
  }
}

document.addEventListener("DOMContentLoaded", async () => {
  document.querySelector("#start-choose").addEventListener("click", () => void chooseDocument());
  document.querySelector("#start-path-form").addEventListener("submit", (event) => {
    event.preventDefault();
    void selectDocument(document.querySelector("#start-path").value);
  });
  document.querySelector("#start-open").addEventListener("click", () => void openSelected());
  try {
    startState.info = await startApi("/api/start");
    renderRecent(startState.info.recent);
    if (!startState.info.dialog) document.querySelector("#start-choose").hidden = true;
  } catch (error) {
    startMessage(error.message, true);
  }
});
