import net from "node:net";
const name = "hz-probe-" + process.pid + "-" + Date.now();
const path = "\\\\.\\pipe\\" + name;
const server = net.createServer((sock) => {
  sock.on("data", (b) => { sock.write("echo:" + b.toString()); sock.end(); });
});
await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(path, () => resolve()); });
const got = await new Promise<string>((resolve, reject) => {
  const c = net.connect(path, () => c.write("hello"));
  let buf = "";
  c.on("data", (b) => { buf += b.toString(); });
  c.on("end", () => resolve(buf));
  c.on("error", reject);
});
console.log("received:", got);
server.close();
process.exit(0);
