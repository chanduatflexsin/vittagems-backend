# Client onboarding demo

A guided, 6-step walkthrough for new API clients: connect → create account (API key) → verify & wallet approval → deposit + proof → mint → transfer/withdraw. Every API call is shown with a copy-paste `curl` and in a live "API calls" drawer.

```bash
cd demo/onboarding && npm install && npm run dev   # http://localhost:4175
# or from the repo root: npm run demo:onboarding
```

Set `VITE_API_URL` (default `http://localhost:5001/api/v1`) or change it in step 1. Wallet approval and mint approval are done by DAO members in `demo/portal`.
