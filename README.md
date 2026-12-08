# n8n-nodes-batchclassify

Label rows and images with your batchclassify labelers right inside n8n, then route every result by confidence: sure answers go straight through, unsure ones go to a human.

Works as a regular node, as an **AI Agent tool**, and as a **trigger** for finished batches and low confidence labels.

## Installation

In n8n, open **Settings > Community Nodes > Install**, enter `n8n-nodes-batchclassify` and install. On self-hosted n8n without the UI installer, run `npm install n8n-nodes-batchclassify` in `~/.n8n/nodes` and restart.

## Credentials

1. In batchclassify, open **API** and create a key. It starts with `bc_live_`.
2. In n8n, add a **Batchclassify API** credential and paste the key. Leave **Base URL** as it is.

n8n checks the key when you save the credential.

## Operations

| Resource | Operations                                                                                                                     |
| -------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Label    | **Label With Labeler** (pick one of your labelers from the list), **Label With Inline Spec** (write the questions in the node) |
| Batch    | Create (from input items or a CSV/TSV/JSON/JSONL file URL), Get, Get Many, Cancel                                              |
| Labeler  | Get, Get Many                                                                                                                  |
| Account  | Get (credit balance, plan, key usage)                                                                                          |

**Label** takes a row or an image. Rows can be auto-mapped from the input item (only the fields the labeler reads are sent), picked field by field, or sent as JSON. Images come from a public https URL or a binary field. Items are sent in groups of up to 25 per request, and every request carries an idempotency key, so n8n retries never charge twice.

## Route by confidence

Every labeled item comes out flat, ready for an **IF** or **Switch** node:

```json
{
	"ticket_id": 101,
	"status": "ok",
	"labels": { "is_urgent": true, "topic": "Billing" },
	"confidence": { "is_urgent": 0.97, "topic": 0.91 },
	"min_confidence": 0.91,
	"low_confidence": false,
	"credits_used": 1,
	"request_id": "...",
	"balance": 4210
}
```

Add an IF node with `{{ $json.min_confidence }}` **is less than** `0.75`: the true branch goes to review, the false branch runs on autopilot. `low_confidence` is the same check at the default 0.75 threshold.

Import [`examples/label-and-route.json`](examples/label-and-route.json) (**Workflows > Import from File**), pick your credential and labeler, and run it.

Turn on **Settings > On Error > Continue (using error output)** to send rows that could not be labeled down a separate branch instead of stopping the workflow.

## Trigger

**batchclassify Trigger** registers a webhook in batchclassify when you activate the workflow and removes it when you deactivate it. Pick the events:

- **Batch Completed**: the batch is done; the item has the summary and result download links
- **Batch Failed**: the batch stopped with an error
- **Low Confidence Label**: an API label came back under your **Min Confidence**

Every event is signed; the trigger checks the signature and timestamp and rejects anything else with 401. batchclassify only sends to public https URLs, so self-hosted n8n needs `WEBHOOK_URL` set to its public address (or a tunnel while testing). If you rotate the signing secret in batchclassify, deactivate and reactivate the workflow.

## AI Agent tool

Add **batchclassify** as a tool of an AI Agent node to let the agent classify text or images with your labelers. Use `$fromAI()` in the Row JSON or Image URL fields to let the agent fill them in.

## Compatibility

Built with `@n8n/node-cli` and tested against n8n 2.x. Requires Node.js 22 or later.

## Development

```sh
npm ci
npm run lint
npm run build
npm test
npm run e2e   # real n8n against a local mock API; N8N_BIN=/path/to/n8n skips npx
```

## Release

The package is published from GitHub Actions with npm provenance (`.github/workflows/publish.yml`, on `v*.*.*` tags), which n8n requires for verified nodes.

One-time setup:

1. Make this GitHub repository public. npm provenance and n8n verification both need a public source repo.
2. npm needs the package to exist before it can trust a workflow, so the first publish uses a token: on npmjs.com create a Granular Access Token with read and write access, add it to this repo as the Actions secret `NPM_TOKEN`, then push the tag: `git tag v0.1.0 && git push origin v0.1.0`.
3. On npmjs.com open the package **Settings > Trusted Publisher**, choose GitHub Actions and enter owner `bitgate`, repository `n8n-nodes-batchclassify`, workflow `publish.yml`. Then delete the `NPM_TOKEN` secret and set publishing access to disallow tokens.
4. Run `npx @n8n/scan-community-package n8n-nodes-batchclassify` and make sure it passes.
5. Submit the package for verification in the [n8n Creator Portal](https://creators.n8n.io). Reviews take up to four weeks.

Every release after that: `npm version patch` (or `minor`) on `master`, then `git push --follow-tags`.

## License

[MIT](LICENSE.md)
