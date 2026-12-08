# Changelog

## Unreleased

- Renamed from labelmydata to batchclassify: package `n8n-nodes-batchclassify`, node types `n8n-nodes-batchclassify.batchclassify` and `n8n-nodes-batchclassify.batchclassifyTrigger`, credential `batchclassifyApi`, webhook signature header `batchclassify-signature`, API keys starting with `bc_live_`

## 0.1.0

- batchclassify node: label rows and images with a saved labeler or an inline spec, batches (create, get, get many, cancel), labelers, account
- batchclassify Trigger: batch completed, batch failed and low confidence label events, signed and verified
- Usable as an AI Agent tool
