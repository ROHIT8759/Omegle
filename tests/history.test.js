const { it, before, after } = require('node:test')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { randomBytes } = require('node:crypto')
const { MongoMemoryServer } = require('mongodb-memory-server-core')
const { io: client } = require('socket.io-client')
const mongoose = require('mongoose')
const { createHistory, timeline } = require('../lib/chatHistory')
let createChatServer

let mongo, connection, history, base, io
const wait = (socket, event) => once(socket, event, { signal: AbortSignal.timeout(8000) }).then(a => a[0])

before(async () => {
    mongo = await MongoMemoryServer.create({ binary: { version: '8.0.17' } })
    process.env.MONGODB_URI = mongo.getUri('chat_test')
    ;({ createChatServer } = require('../server'))
    connection = await mongoose.createConnection(process.env.MONGODB_URI).asPromise()
    history = await createHistory(connection, randomBytes(32).toString('hex'))
    const chat = createChatServer((req, res) => res.end(), history)
    io = chat.io
    chat.server.listen(0, '127.0.0.1')
    await once(chat.server, 'listening')
    base = 'http://127.0.0.1:' + chat.server.address().port
})

after(async () => {
    if (io) await new Promise(resolve => io.close(resolve))
    await connection?.close()
    await mongo?.stop()
})

function read(grant, query = '', token = grant.access.token) {
    return fetch(base + '/api/history/' + grant.id + query, {
        headers: token ? { Authorization: 'Bearer ' + token } : {}
    })
}

it('rejects absent, invalid and cross-conversation tokens', async () => {
    const [guest] = await history.open()
    const [other] = await history.open()
    assert.equal((await read(guest, '', null)).status, 401)
    assert.equal((await read(guest, '', 'invalid')).status, 401)
    assert.equal((await read(guest, '', other.access.token)).status, 403)
})

it('checks current membership on both read and write', async () => {
    const [one, two] = await history.open()
    await connection.models.Conversation.updateOne({ _id: one.id }, { $pull: { members: one.member } })
    assert.equal((await read(one)).status, 403)
    assert.equal(await history.append(one, 'no longer a member'), false)
    assert.deepEqual((await (await read(two)).json()).messages, [])
})

it('enforces expiry even before the TTL sweep runs', async () => {
    const [guest] = await history.open()
    await connection.models.Conversation.updateOne({ _id: guest.id }, { expiresAt: new Date(0) })
    assert.equal((await read(guest)).status, 403)
    assert.equal(await history.append(guest, 'too late'), false)
    for (const Model of Object.values(connection.models)) {
        assert.ok((await Model.listIndexes()).some(i => i.key.expiresAt && i.expireAfterSeconds === 0))
    }
})

it('bounds page size and validates cursors', async () => {
    const [guest] = await history.open()
    for (const query of ['?limit=0', '?limit=51', '?limit=1.5', '?before=bad', '?before=', '?limit=2&limit=3']) {
        assert.equal((await read(guest, query)).status, 400)
    }
})

it('pages a 1,000-message timeline with equal timestamps using the compound index', async () => {
    const [guest] = await history.open()
    const { Message } = connection.models
    const now = Date.now()
    await Message.insertMany(Array.from({ length: 1000 }, (_, i) => ({
        conversationId: guest.id, sender: guest.member, text: String(i),
        createdAt: new Date(now - Math.floor(i / 100) * 1000), expiresAt: new Date(now + 3600000)
    })))
    const seen = new Set()
    let cursor = null
    let pages = 0
    do {
        const response = await read(guest, '?limit=50' + (cursor ? '&before=' + cursor : ''))
        assert.equal(response.status, 200)
        const { messages, next } = await response.json()
        assert.equal(messages.length, 50)
        for (const row of messages) {
            assert.ok(!seen.has(row.id))
            seen.add(row.id)
        }
        const plans = []
        await timeline(Message, guest.id, cursor, 50, plan => plans.push(plan))
        for (const plan of plans) {
            const winning = JSON.stringify(plan.queryPlanner.winningPlan)
            assert.match(winning, /conversation_timeline/)
            assert.doesNotMatch(winning, /"stage":"(SORT|COLLSCAN)"/)
        }
        const examined = plans.reduce((sum, plan) => sum + plan.executionStats.totalDocsExamined, 0)
        assert.ok(examined <= 51, 'examined ' + examined + ' documents')
        console.log('Page', pages + 1, 'examined', examined, 'documents')
        cursor = next
        pages++
        assert.ok(pages <= 20)
    } while (cursor)
    assert.equal(pages, 20)
    assert.equal(seen.size, 1000)
})

async function match(t, optIn) {
    const sockets = [true, optIn].map(saveText => client(base, {
        transports: ['websocket'], auth: { saveText }, forceNew: true, reconnection: false
    }))
    const [a, b] = sockets
    t.after(() => sockets.forEach(s => s.close()))
    await Promise.all(sockets.map(s => wait(s, 'connect')))
    const matched = sockets.map(s => wait(s, 'matched'))
    const waiting = wait(a, 'searching')
    a.emit('find-stranger')
    await waiting
    b.emit('find-stranger')
    const [first, second] = await Promise.all(matched)
    return { a, b, first, second }
}

it('relays without saving when one participant declines', async t => {
    const { Message, Conversation } = connection.models
    const previous = [await Message.countDocuments(), await Conversation.countDocuments()]
    const { a, b, first, second } = await match(t, false)
    assert.equal(first.history, undefined)
    assert.equal(second.history, undefined)
    const arrived = wait(b, 'message')
    a.emit('message', 'not stored')
    assert.equal((await arrived).text, 'not stored')
    assert.deepEqual([await Message.countDocuments(), await Conversation.countDocuments()], previous)
})

it('saves live text for both participants and retains scoped read access after disconnect', async t => {
    const { a, b, first, second } = await match(t, true)
    assert.notEqual(first.history.token, second.history.token)
    const arrived = wait(b, 'message')
    a.emit('message', { text: 'hello', sender: 'ignored', conversationId: 'ignored' })
    assert.equal((await arrived).text, 'hello')
    const rejected = wait(a, 'message-rejected')
    a.emit('message', 'x'.repeat(4001))
    await rejected
    const left = wait(b, 'stranger-disconnected')
    a.close()
    await left
    for (const [access, mine] of [[first.history, true], [second.history, false]]) {
        const response = await read({ id: access.id, access })
        assert.match(response.headers.get('cache-control'), /no-store/)
        const { messages } = await response.json()
        assert.equal(messages.length, 1)
        assert.equal(messages[0].text, 'hello')
        assert.equal(messages[0].mine, mine)
        assert.equal(messages[0].sender, undefined)
    }
})

it('a reconnected socket receives a new grant and cannot inherit the old room', async t => {
    const { a, b, first } = await match(t, true)
    const left = wait(b, 'stranger-disconnected')
    a.disconnect()
    await left
    const connected = wait(a, 'connect')
    a.connect()
    await connected
    const matched = wait(a, 'matched')
    const waiting = wait(a, 'searching')
    a.emit('find-stranger')
    await waiting
    b.emit('find-stranger')
    const { history: next } = await matched
    assert.notEqual(next.id, first.history.id)
    assert.equal((await read({ id: first.history.id, access: next })).status, 403)
    const arrived = wait(b, 'message')
    a.emit('message', 'after reconnect')
    await arrived
    const earlier = await read({ id: first.history.id, access: first.history })
    assert.deepEqual((await earlier.json()).messages, [])
})
