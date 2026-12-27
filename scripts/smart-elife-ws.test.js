const assert = require("node:assert/strict");
const { once } = require("node:events");
const { test } = require("node:test");
const { WebSocketServer } = require("ws");
const { default: SmartELifeClient } = require("../dist/core/smart-elife/smart-elife-client");
const { ClientResponseCode } = require("../dist/core/smart-elife/responses");

const expired = JSON.stringify({
    result: { status: "rs0303", message: "만료된 클라우드토큰 입니다.", error: "" },
});

function makeClient() {
    const log = { info() {}, debug() {}, warn() {}, error() {} };
    const client = new SmartELifeClient(log, { username: "test", password: "test", uuid: "test" });
    let session = 0;
    client.fetchWithJSessionId = async url => {
        const path = new URL(url).pathname;
        switch(path) {
            case "/common/nativeToken.ajax":
                return { ok: true, json: async () => ({ value: "csrf" }) };
            case "/login.ajax": {
                client.jsessionId = "session-" + ++session;
                const login = { errCode: "", userInfo: {}, daelim_elife: "http-" + session };
                return { ok: true, status: 200, text: async () => JSON.stringify(login) };
            }
            case "/main/home.do":
                // A readable device list makes the first page eligible for caching.
                return { text: async () => `_deviceListByType = [];
                    { roomKey: "room", userKey: "user", accessToken: "cloud-${client.jsessionId}" }` };
            default:
                throw new Error("Unexpected request " + path);
        }
    };
    return client;
}

async function connect(t) {
    const client = makeClient();
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(server, "listening");
    client.ws.baseUrl = "http://127.0.0.1:" + server.address().port;
    t.after(() => {
        client.ws.wsClosedByUser = true;
        client.ws.clearWebSocketReconnectTimer();
        for(const socket of server.clients) socket.terminate();
        server.close();
    });

    async function nextConnection() {
        const [socket, request] = await once(server, "connection");
        const [data] = await once(socket, "message");
        return { socket, cookie: request.headers.cookie, first: JSON.parse(data) };
    }

    assert.equal(await client.signIn(), ClientResponseCode.SUCCESS);
    const opening = nextConnection();
    await client.ws.serve();
    const { socket, first } = await opening;
    assert.equal(first.accessToken, "cloud-session-1");
    return { client, socket, nextConnection };
}

test("a new sign-in reads the cloud token from the new session's home page", async () => {
    const client = makeClient();
    await client.signIn();
    assert.equal(client.getWebSocketCredentials().accessToken, "cloud-session-1");
    await client.signIn();
    assert.equal(client.getWebSocketCredentials().accessToken, "cloud-session-2");
});

test("headerless rs0303 renews the session once and resumes polling", { timeout: 5000 }, async t => {
    const { client, socket, nextConnection } = await connect(t);
    const signIn = t.mock.method(client, "signIn");
    await client.requestDeviceStatus(["light"]);
    const reopening = nextConnection();
    socket.send(expired);
    socket.send(expired);
    const renewed = await reopening;
    assert.equal(renewed.cookie, "JSESSIONID=session-2");
    assert.equal(renewed.first.accessToken, "cloud-session-2");
    assert.equal(signIn.mock.callCount(), 1);

    const poll = once(renewed.socket, "message");
    await client.requestDeviceStatus(["light"]);
    const [data] = await poll;
    assert.equal(JSON.parse(data).accessToken, "cloud-session-2");
    const response = new Promise(resolve => client.addListener("light", (_, error) => resolve(error)));
    renewed.socket.send(JSON.stringify({ header: { type: "light" }, result: { status: "000" } }));
    assert.equal((await response).code, 0);
});

test("other device errors still reach listeners even if the message mentions rs0303", { timeout: 5000 }, async t => {
    const { client, socket } = await connect(t);
    const response = new Promise(resolve => client.addListener("light", (_, error) => resolve(error)));
    socket.send(JSON.stringify({ header: { type: "light" }, result: { status: "500", message: "rs0303" } }));
    assert.deepEqual(await response, { code: 500, message: "rs0303" });
});

test("failed re-authentication backs off without sending stale polls and retries", { timeout: 5000 }, async t => {
    const { client, socket, nextConnection } = await connect(t);
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    const signIn = t.mock.method(client, "signIn");
    signIn.mock.mockImplementationOnce(async () => { throw new Error("login unavailable"); });
    const closed = once(client.ws.ws, "close");
    socket.send("accountError2");
    await closed;

    t.mock.timers.tick(1000);
    await new Promise(setImmediate);
    assert.equal(signIn.mock.callCount(), 1);
    assert.equal(await client.sendJson({ accessToken: "stale" }), false);

    t.mock.timers.tick(14_999);
    assert.equal(signIn.mock.callCount(), 1);
    const reopening = nextConnection();
    t.mock.timers.tick(1);
    const renewed = await reopening;
    assert.equal(signIn.mock.callCount(), 2);
    assert.equal(renewed.first.accessToken, "cloud-session-2");
});
