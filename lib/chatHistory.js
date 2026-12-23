const express = require('express')
const jwt = require('jsonwebtoken')
const mongoose = require('mongoose')
const { randomUUID } = require('node:crypto')

const lifetime = 3600
const audience = 'chat-history'
const order = { createdAt: -1, _id: -1 }
const objectId = /^[0-9a-f]{24}$/

function models(connection) {
    const expiresAt = { type: Date, required: true, expires: 0 }
    const room = new mongoose.Schema({
        members: { type: [String], required: true, validate: a => a.length === 2 && a[0] !== a[1] },
        expiresAt
    }, { versionKey: false })
    const message = new mongoose.Schema({
        conversationId: { type: mongoose.Schema.Types.ObjectId, required: true },
        sender: { type: String, required: true },
        text: { type: String, required: true, maxlength: 4000 },
        createdAt: { type: Date, required: true, default: Date.now },
        expiresAt
    }, { versionKey: false })
    message.index({ conversationId: 1, ...order }, { name: 'conversation_timeline' })
    return {
        Conversation: connection.model('Conversation', room),
        Message: connection.model('Message', message)
    }
}

// The ObjectId breaks ties between messages written in the same millisecond.
async function timeline(Message, conversationId, before, size, inspect) {
    // Use two bounded index ranges. A single $or can scan all newer messages
    // in a conversation when MongoDB chooses a filter after the index scan.
    const take = async (bounds, limit) => {
        const query = Message.find({ conversationId, ...bounds }).sort(order).limit(limit).lean()
        if (inspect) inspect(await query.clone().explain('executionStats'))
        return query
    }
    if (!before) return take({}, size + 1)
    const [ms, id] = before.split('.')
    const createdAt = new Date(Number(ms))
    const same = await take({ createdAt, _id: { $lt: id } }, size + 1)
    if (same.length > size) return same
    const older = await take({ createdAt: { $lt: createdAt } }, size + 1 - same.length)
    return same.concat(older)
}

async function createHistory(connection, key) {
    if (typeof key !== 'string' || Buffer.byteLength(key) < 32) {
        throw new Error('CHAT_HISTORY_SECRET must be at least 32 bytes')
    }
    const { Conversation, Message } = models(connection)
    await Promise.all([Conversation.init(), Message.init()])

    async function open() {
        const members = [randomUUID(), randomUUID()]
        const expiresAt = new Date(Date.now() + lifetime * 1000)
        const room = await Conversation.create({ members, expiresAt })
        const id = String(room._id)
        return members.map(member => ({
            id, member,
            access: {
                id,
                token: jwt.sign({ room: id }, key, {
                    subject: member, audience, expiresIn: lifetime, algorithm: 'HS256'
                })
            }
        }))
    }

    function membership(id, member) {
        return Conversation.findOne({ _id: id, members: member, expiresAt: { $gt: new Date() } }).lean()
    }

    // The socket handler supplies a server-held grant, never a client-supplied sender or room.
    async function append(grant, text) {
        const room = await membership(grant.id, grant.member)
        if (!room) return false
        await Message.create({
            conversationId: room._id, sender: grant.member, text, expiresAt: room.expiresAt
        })
        return true
    }

    const api = express()
    api.disable('x-powered-by')
    api.use((req, res, next) => {
        res.set('Cache-Control', 'private, no-store')
        next()
    })
    api.get('/api/history/:id', async (req, res) => {
        const { id } = req.params
        const { before, limit = '25' } = req.query
        if (!objectId.test(id) || typeof limit !== 'string' || !/^([1-9]|[1-4]\d|50)$/.test(limit) ||
            (before !== undefined && (typeof before !== 'string' || !/^\d{13}\.[0-9a-f]{24}$/.test(before)))) {
            return res.sendStatus(400)
        }
        const token = /^Bearer (\S+)$/.exec(req.get('authorization') || '')?.[1]
        let claims
        try {
            claims = jwt.verify(token, key, { algorithms: ['HS256'], audience })
        } catch {
            return res.sendStatus(401)
        }
        if (claims.room !== id || typeof claims.sub !== 'string' || !await membership(id, claims.sub)) {
            return res.sendStatus(403)
        }
        const size = Number(limit)
        const rows = await timeline(Message, id, before, size)
        const page = rows.slice(0, size)
        const last = page.at(-1)
        res.json({
            messages: page.map(row => ({
                id: String(row._id), mine: row.sender === claims.sub, text: row.text, createdAt: row.createdAt
            })),
            next: rows.length > size ? last.createdAt.getTime() + '.' + last._id : null
        })
    })
    api.use((error, req, res, next) => res.sendStatus(503))
    return { api, open, append }
}

async function connectHistory(uri, key) {
    const connection = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 5000 }).asPromise()
    try {
        return await createHistory(connection, key)
    } catch (error) {
        await connection.close()
        throw error
    }
}

module.exports = { connectHistory, createHistory, timeline }
