const send = (ws, obj) => ws.send(JSON.stringify({ v: 1, ...obj }));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const openSocket = (name) =>
  new Promise((resolve) => {
    const ws = new WebSocket("ws://localhost:8787/ws");
    ws.onopen = () => resolve(ws);
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.type === "error") console.log(`[${name}] ERROR:`, m.code, m.message);
      if (m.type === "event") {
        if (m.eventType === "dummy_shown") {
          console.log(`[${name}] DUMMY_SHOWN: stoel=${m.payload.dummySeat} (${m.payload.cards.length} kaarten)`);
        } else if (m.eventType === "card_played" || m.eventType === "trick_won" || m.eventType === "bid_made") {
          console.log(`[${name}] #${m.seq} ${m.eventType}:`, JSON.stringify(m.payload));
        }
      }
    };
  });

// 1. Verbind alle 4 stoelen
const [n, o, z, w] = await Promise.all([
  openSocket("N"),
  openSocket("O"),
  openSocket("Z"),
  openSocket("W"),
]);

send(n, { type: "hello", token: "seat:N", clientName: "Noord" });
send(o, { type: "hello", token: "seat:O", clientName: "Oost" });
send(z, { type: "hello", token: "seat:Z", clientName: "Zuid" });
send(w, { type: "hello", token: "seat:W", clientName: "West" });
await wait(150);

// 2. Start het bord
send(n, { type: "start_mock_board" });
await wait(150);

// 3. Biedverloop: 1SA (N) - Pas (O) - Pas (Z) - Pas (W)
send(n, { type: "bid", call: "1SA" }); await wait(80);
send(o, { type: "bid", call: "Pas" }); await wait(80);
send(z, { type: "bid", call: "Pas" }); await wait(80);
send(w, { type: "bid", call: "Pas" }); await wait(150);

// 4. Uitkomst (Oost) -> dummy Z moet open gaan
send(o, { type: "play", card: "♠V" }); await wait(150);

// 5. Leider (N) speelt voor dummy Z (Z heeft ♠B)
send(n, { type: "play", card: "♠B" }); await wait(100);

// 6. West speelt (W heeft ♠10)
send(w, { type: "play", card: "♠10" }); await wait(100);

// 7. Leider (N) speelt voor zichzelf (N heeft ♠A) -> slag compleet (trick_won)
send(n, { type: "play", card: "♠A" }); await wait(200);

[n, o, z, w].forEach((ws) => ws.close());
