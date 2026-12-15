import readline from "node:readline";
import readlinePromises from "node:readline/promises";

export async function textPrompt({ message, defaultValue = "", input = process.stdin, output = process.stdout, color }) {
  const rl = readlinePromises.createInterface({ input, output });
  try {
    const hint = defaultValue ? color.dim(` (${defaultValue})`) : "";
    const answer = (await rl.question(`${color.amber("◆")} ${color.bold(message)}${hint}: `)).trim();
    return answer || defaultValue;
  } finally {
    rl.close();
  }
}

export async function confirmPrompt({ message, defaultValue = true, input = process.stdin, output = process.stdout, color }) {
  const rl = readlinePromises.createInterface({ input, output });
  try {
    const hint = defaultValue ? "Y/n" : "y/N";
    const answer = (await rl.question(`${color.amber("◆")} ${color.bold(message)} ${color.dim(`(${hint})`)}: `))
      .trim()
      .toLowerCase();
    if (!answer) {
      return defaultValue;
    }
    return answer === "y" || answer === "yes" || answer === "true" || answer === "1";
  } finally {
    rl.close();
  }
}

export async function selectPrompt({
  message,
  options,
  initialIndex = 0,
  input = process.stdin,
  output = process.stdout,
  color,
}) {
  if (!input.isTTY || typeof input.setRawMode !== "function") {
    const rl = readlinePromises.createInterface({ input, output });
    try {
      output.write(`${color.amber("◆")} ${color.bold(message)}\n`);
      options.forEach((opt, idx) => {
        const marker = idx === initialIndex ? "*" : " ";
        output.write(`  ${marker} [${idx + 1}] ${opt.label}${opt.hint ? ` — ${opt.hint}` : ""}\n`);
      });
      const raw = (
        await rl.question(`  Select [1-${options.length}] (default ${initialIndex + 1}): `)
      ).trim();
      const parsed = Number.parseInt(raw, 10);
      if (Number.isInteger(parsed) && parsed >= 1 && parsed <= options.length) {
        return options[parsed - 1].value;
      }
      const byId = options.find((o) => o.value.toLowerCase() === raw.toLowerCase());
      return byId ? byId.value : options[initialIndex].value;
    } finally {
      rl.close();
    }
  }

  return new Promise((resolve, reject) => {
    let selected = initialIndex;
    let renderedLines = 0;

    const render = () => {
      if (renderedLines > 0) {
        readline.moveCursor(output, 0, -renderedLines);
        readline.clearScreenDown(output);
      }
      const lines = [`${color.amber("◆")} ${color.bold(message)} ${color.dim("(↑/↓ to move, Enter to select)")}`];
      for (let i = 0; i < options.length; i++) {
        const opt = options[i];
        const active = i === selected;
        const radio = active ? color.sage("●") : color.dim("○");
        const title = active ? color.cream(opt.label) : opt.label;
        const hint = opt.hint ? ` ${color.dim(`— ${opt.hint}`)}` : "";
        lines.push(`  ${radio} ${title}${hint}`);
      }
      renderedLines = lines.length;
      output.write(`${lines.join("\n")}\n`);
    };

    const cleanup = () => {
      input.setRawMode(false);
      input.pause();
      input.removeListener("keypress", onKeypress);
    };

    const onKeypress = (_str, key) => {
      if (!key) {
        return;
      }
      if (key.ctrl && key.name === "c") {
        cleanup();
        reject(new Error("Cancelled by user."));
        return;
      }
      if (key.name === "up" || key.name === "k") {
        selected = (selected - 1 + options.length) % options.length;
        render();
      } else if (key.name === "down" || key.name === "j") {
        selected = (selected + 1) % options.length;
        render();
      } else if (key.name === "return" || key.name === "enter") {
        cleanup();
        if (renderedLines > 0) {
          readline.moveCursor(output, 0, -renderedLines);
          readline.clearScreenDown(output);
        }
        output.write(`${color.green("✔")} ${color.bold(message)} ${color.sage(options[selected].label)}\n`);
        resolve(options[selected].value);
      }
    };

    readline.emitKeypressEvents(input);
    input.setRawMode(true);
    input.resume();
    input.on("keypress", onKeypress);
    render();
  });
}
