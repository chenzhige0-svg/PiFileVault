import { appendFileSync } from "node:fs";

const pidFlag = process.argv.indexOf("--pid-file");
if (pidFlag >= 0) {
  const pidFile = process.argv[pidFlag + 1];
  if (pidFile) appendFileSync(pidFile, `${process.pid}\n`);
}

let buffer = "";
let sessionGeneration = 0;
const hang = process.argv.includes("--hang");
const submit = process.argv.includes("--submit");
const toolFlood = process.argv.includes("--tool-flood");
const textOnly = process.argv.includes("--text-only");

function write(record) {
  process.stdout.write(`${JSON.stringify(record)}\n`);
}

function emitSubmittedPlan() {
  write({
    type: "tool_execution_start",
    toolCallId: "call_submit_1",
    toolName: "pifv_submit_plan",
    args: { targetDir: "Workspace/Finance" },
  });
  write({
    type: "tool_execution_end",
    toolCallId: "call_submit_1",
    toolName: "pifv_submit_plan",
    isError: false,
    result: {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            targetDir: "Workspace/Finance",
            targetName: "submitted-statement.pdf",
            category: "Finance",
            confidence: 0.77,
            isNewDir: false,
            strategy: "move",
            reasons: ["submitted via tool"],
            tags: ["structured"],
          }),
        },
      ],
      details: { submitted: true },
    },
  });
  write({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "Submitted the plan." }] },
  });
  write({ type: "agent_settled", aborted: false });
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (;;) {
    const newline = buffer.indexOf("\n");
    if (newline < 0) break;
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    const command = JSON.parse(line);

    if (command.type === "abort") {
      write({ type: "response", command: "abort", success: true });
      write({ type: "agent_settled", aborted: true });
      continue;
    }

    if (command.type === "new_session") {
      sessionGeneration += 1;
      write({
        id: command.id,
        type: "response",
        command: "new_session",
        success: true,
        data: { cancelled: false },
      });
      continue;
    }

    if (command.type === "get_state") {
      write({
        id: command.id,
        type: "response",
        command: "get_state",
        success: true,
        data: { model: { input: textOnly ? ["text"] : ["text", "image"] } },
      });
      continue;
    }

    if (command.type !== "prompt") continue;
    if (hang) continue;

    write({
      id: command.id,
      type: "response",
      command: "prompt",
      success: true,
      data: { disposition: "started" },
    });

    if (toolFlood) {
      for (let index = 0; index < 10; index += 1) {
        write({
          type: "tool_execution_start",
          toolCallId: `call_probe_${index}`,
          toolName: "pifv_read_text",
          args: { path: `/vault/note-${index}.txt` },
        });
      }
      continue;
    }

    if (submit) {
      emitSubmittedPlan();
      continue;
    }

    const imageCount = Array.isArray(command.images) ? command.images.length : 0;
    write({
      type: "message_end",
      message: {
        role: "assistant",
        content: [
          {
            type: "text",
            text: `\`\`\`json\n${JSON.stringify({
              targetDir: "Workspace/Documents/PDF",
              targetName: "widget-manual.pdf",
              category: "Documents/PDF",
              confidence: 0.91,
              isNewDir: false,
              strategy: "move",
              reasons: ["fake pi", `images ${imageCount}`, `session ${sessionGeneration}`],
            })}\n\`\`\``,
          },
        ],
      },
    });
    write({ type: "agent_settled", aborted: false });
  }
});

process.stdin.on("end", () => process.exit(0));
