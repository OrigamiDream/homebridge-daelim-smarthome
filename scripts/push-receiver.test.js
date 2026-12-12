const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { test } = require("node:test");
const { MCSProtoTag, Variables } = require("@eneris/push-receiver/dist/constants");
const { default: Parser } = require("@eneris/push-receiver/dist/parser");
const { mcs_proto } = require("@eneris/push-receiver/dist/protos");

function connect(t) {
    const socket = new EventEmitter();
    const parser = new Parser(socket);
    const messages = [];
    parser.on("message", message => messages.push(message));
    t.after(() => parser.destroy());

    const login = { id: "test-session" };
    socket.emit("data", Buffer.concat([
        Buffer.from([Variables.kMCSVersion, MCSProtoTag.kLoginResponseTag]),
        mcs_proto.LoginResponse.encodeDelimited(login).finish(),
    ]));
    assert.deepEqual(messages.shift(), { tag: MCSProtoTag.kLoginResponseTag, object: login });
    return { socket, messages };
}

test("a push split inside its length header is delivered exactly once", t => {
    const { socket, messages } = connect(t);
    const push = { from: "sender", category: "test", rawData: Buffer.alloc(192, 42) };
    const tag = MCSProtoTag.kDataMessageStanzaTag;
    const frame = Buffer.concat([
        Buffer.from([tag]),
        mcs_proto.DataMessageStanza.encodeDelimited(push).finish(),
    ]);

    // The first length byte has its continuation bit set. Wait for the next byte.
    assert.ok(frame[1] & 0x80);
    for (let i = 0; i < frame.length; i++) {
        assert.equal(messages.length, 0);
        socket.emit("data", frame.subarray(i, i + 1));
    }
    assert.deepEqual(messages, [{ tag, object: push }]);
});

test("a burst of buffered heartbeats drains without exhausting the stack", t => {
    const { socket, messages } = connect(t);
    const ping = Buffer.from([MCSProtoTag.kHeartbeatPingTag, 0]);
    const count = 10_000;
    socket.emit("data", Buffer.concat(Array(count).fill(ping)));
    assert.equal(messages.length, count);
    assert.ok(messages.every(message => message.tag === MCSProtoTag.kHeartbeatPingTag));
});
