const send = (ws, obj) => ws.send(JSON.stringify({ v: 1, ...obj }));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const n = new WebSocket("ws://localhost:8787/ws");
const o = new WebSocket("ws://localhost:8787/ws");

let oLastSeq = 0;
n.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.type === "event" && m.eventType === "dummy_shown") {
    console.log("N DUMMY_SHOWN:", m.payload.dummySeat, m.payload.cards.length, "kaarten");
  }
  if (m.type === "event" && m.eventType === "trick_won") {
    console.log("N TRICK_WON:", m.payload);
  }
};
o.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (typeof m.seq === "number" && m.seq > oLastSeq) oLastSeq = m.seq;
  if (m.type === "event") console.log("O EVENT:", m.seq, m.eventType, m.payload);
};

await Promise.all([
  new Promise((r) => (n.onopen = r)),
  new Promise((r) => (o.onopen = r)),
]);

send(n, { type: "hello", token: "seat:N", clientName: "Noord" });
send(o, { type: "hello", token: "seat:O", clientName: "Oost" });
await wait(150);

send(n, { type: "start_mock_board" });
await wait(150);

// 1SA - Pas - Pas - Pas (in de mock mag N ook even de passes sturen of via seat_claim testen)
send(n, { type: "bid", call: "1SA" });
await wait(80);
send(o, { type: "bid", call: "Pas" });
await wait(80);
await wait(150);

const savedSeq = oLastSeq;
o.close();
await wait(100);

const o2 = new WebSocket("ws://localhost:8787/ws");
o2.onmessage = (e) => console.log("O2 RECONNECT:", e.data);
await new Promise((r) => (o2.onopen = r));
send(o2, { type: "hello", token: "seat:O", clientName: "Oost", lastSeq: savedSeq });
await wait(250);

n.close();
o2.close();
