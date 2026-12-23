// Run after npm run build. Requires Playwright Chromium or CHAT_BROWSER_CHANNEL=chrome.
const { test } = require('node:test')
const { once } = require('node:events')
const { randomBytes } = require('node:crypto')
const { chromium } = require('playwright')
const { MongoMemoryServer } = require('mongodb-memory-server-core')
const mongoose = require('mongoose')
const { createHistory } = require('../lib/chatHistory')
const next = require('next')

test('two browser sessions opt in, exchange text and review their own history', async t => {
    const mongo = await MongoMemoryServer.create({ binary: { version: '8.0.17' } })
    // Force the local service only, even when the developer has a configured .env.
    process.env.MONGODB_URI = mongo.getUri('browser_test')
    const { createChatServer } = require('../server')
    const connection = await mongoose.createConnection(process.env.MONGODB_URI).asPromise()
    const app = next({ dev: false, hostname: '127.0.0.1' })
    let browser, chat
    t.after(async () => {
        await browser?.close()
        if (chat) await new Promise(resolve => chat.io.close(resolve))
        await app.close()
        await connection.close()
        await mongo.stop()
    })
    await app.prepare()
    const history = await createHistory(connection, randomBytes(32).toString('hex'))
    chat = createChatServer(app.getRequestHandler(), history)
    chat.server.listen(0, '127.0.0.1')
    await once(chat.server, 'listening')
    const origin = 'http://127.0.0.1:' + chat.server.address().port
    browser = await chromium.launch({ channel: process.env.CHAT_BROWSER_CHANNEL })
    async function join() {
        const page = await browser.newPage()
        page.setDefaultTimeout(10000)
        await page.route('**/*', route => route.request().url().startsWith(origin + '/') ?
            route.continue() : route.abort())
        await page.goto(origin)
        await page.getByRole('button', { name: 'Text', exact: true }).click()
        await page.getByRole('checkbox', { name: /Save text/ }).check()
        await page.getByRole('button', { name: 'I Agree' }).click()
        return page
    }
    const [alice, bob] = await Promise.all([join(), join()])
    const saved = page => page.getByRole('button', { name: 'Saved text' })
    await saved(alice).waitFor()
    const input = alice.getByPlaceholder('Type a message...')
    await input.fill('temporary browser fixture')
    await input.press('Enter')
    await bob.getByText('temporary browser fixture', { exact: true }).waitFor()
    for (const page of [alice, bob]) {
        await saved(page).click()
        const modal = page.getByRole('dialog')
        await modal.getByText('temporary browser fixture', { exact: true }).waitFor()
        await modal.getByText(page === alice ? 'You' : 'Stranger', { exact: true }).waitFor()
        await page.keyboard.press('Escape')
        await modal.waitFor({ state: 'hidden' })
    }
})
