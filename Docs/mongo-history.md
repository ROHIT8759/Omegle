# Opt-in chat history

Run the custom Node server with Node 22 or 24. Set server-only MONGODB_URI to a dedicated database and CHAT_HISTORY_SECRET to a randomly generated secret of at least 32 bytes. Keep both outside source control. Install with `npm ci` and use `npm run dev`. For a production build use `npm run build` and run server.js with NODE_ENV=production. Serve over HTTPS. Startup fails if the configured database or signing key is unavailable.

With MONGODB_URI set, MongoDB replaces the server's Supabase logging path. Without it the original behavior remains. This feature does not modify prior Supabase records or Cloudinary uploads.

## User flow

Each participant opts in before matching. Only mutual consent enables the Saved text dialog. Messages with images are excluded. MongoDB stores random participant identifiers, times and text, without socket IDs or IP addresses. Both the conversation and its messages expire one hour after matching. The API checks this deadline directly. MongoDB's TTL monitor removes expired records asynchronously. This is not end-to-end encryption.

The server sends each party a different room-scoped JWT. React keeps the token in memory. GET /api/history/:id takes the token in the Authorization bearer header. It returns only the text, message ID, timestamp, relative sender and next cursor. Treat the token like a password. A valid token can read the prior conversation until expiry even after disconnect. Reconnecting creates a new match with a separate grant. Writes are Socket.IO events bound to the server's current room. Chat delivery remains live if persistence fails, and the sender gets a warning.

## Reproduce the checks

1. `npm ci` then `npm run test:history`. The first run downloads MongoDB 8.0.17 into the test runner's local cache. Tests start a temporary local mongod and never use a configured production database.
2. `npm run build`, `npx playwright install chromium` and `npm run test:history:browser`. Alternatively set CHAT_BROWSER_CHANNEL=chrome for a local Chrome installation. The test uses two isolated contexts, opts both in and opens the saved conversation from both sides.
3. The timeline test inserts 1,000 messages across ten tied timestamps and reads all twenty 50-message pages. Each page fetches up to one extra row to find the next cursor. It checks MongoDB executionStats for the compound (conversationId, createdAt, _id) index, no blocking sort, no collection scan and at most 51 documents examined per page. The cursor splits the equal-time and earlier-time ranges to bound the work. These checks concern document reads on a synthetic dataset, not latency on a hosted cluster.

The older Supabase integration suite requires separately provisioned credentials. Keep it off production data.
