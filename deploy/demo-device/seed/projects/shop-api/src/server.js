// Sample service for the WECOMMANDER demo device. Not run; read and edit it.
const http = require("node:http");

const products = [
  { id: 1, name: "Coffee beans", price: 12.5 },
  { id: 2, name: "Tea sampler", price: 9.0 },
];

http.createServer((req, res) => {
  if (req.url === "/health") return res.end("ok");
  if (req.url === "/products") {
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify(products));
  }
  res.statusCode = 404;
  res.end("not found");
}).listen(process.env.PORT || 3000);
