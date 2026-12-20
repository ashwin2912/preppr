// Stand-in for a real brain (docs/brain-contract.md): fixed answers, no AI.
import { createServer } from "node:http";

const answer = (text) => {
  if (/hour|open|close/i.test(text)) return "We're open Monday to Saturday, 9 to 6.";
  if (/deliver|ship/i.test(text)) return "We deliver within 10 miles, usually the next day.";
  return `(demo brain) You said: "${text}"`;
};

createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    try {
      const { message } = JSON.parse(raw);
      res.setHeader("content-type", "application/json").end(JSON.stringify({ replies: [{ text: answer(message.text) }] }));
    } catch {
      res.writeHead(400).end();
    }
  });
}).listen(8091, "127.0.0.1");
process.on("SIGTERM", () => process.exit(0));
