<div align="center">

# SifraAI

### A configurable voice assistant builder for websites

SifraAI is a full-stack JavaScript application for creating a website assistant that can answer short visitor questions, speak responses in the browser, and navigate to configured website pages from voice commands. The application includes a React dashboard for Google sign-in, assistant setup, embed-code generation, and billing, plus an Express API that stores user configuration in MongoDB and calls the Gemini API with each user's saved API key.

![JavaScript](https://img.shields.io/badge/JavaScript-ESM-F7DF1E?logo=javascript&logoColor=000)
![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=000)
![Vite](https://img.shields.io/badge/Vite-8-646CFF?logo=vite&logoColor=fff)
![Express](https://img.shields.io/badge/Express-5-000000?logo=express&logoColor=fff)
![MongoDB](https://img.shields.io/badge/MongoDB-Mongoose-47A248?logo=mongodb&logoColor=fff)

</div>

## Overview

SifraAI solves the integration problem of adding a lightweight voice assistant to a website without building a custom chat interface for each site. A signed-in user configures assistant identity, business context, tone, theme, page-navigation keywords, and a Gemini API key. The app then generates a script tag that injects a floating assistant widget into a website.

At runtime, the widget uses browser speech recognition to capture a visitor's question, sends it to the SifraAI backend with the configured user ID, and plays the backend response through browser speech synthesis. The backend either returns a navigation action when the visitor asks to open a configured page, or builds a short prompt from the stored assistant configuration and calls Gemini.

The implementation is technically meaningful because it combines a protected builder dashboard, per-user assistant configuration, an embeddable public widget, MongoDB persistence, Gemini response generation, browser voice APIs, and Razorpay order verification in one JavaScript application.

## Key Features

- **Google-based sign-in flow**: The React client uses Firebase Google authentication, then posts the signed-in user's name and email to the Express backend. The backend creates or reuses a MongoDB user record and stores a JWT in a cookie.
- **Protected dashboard routes**: The client checks `/api/user/current-user` on load and guards the home, builder, and billing pages behind a `ProtectedRoute` component.
- **Assistant builder**: Users can configure assistant name, business name, business type, business description, tone, visual theme, Gemini API key, and navigation pages.
- **Embeddable assistant widget**: `Client/public/assistant.js` injects a floating button and popup into a host page, loads widget CSS, fetches assistant configuration, captures speech, calls the public assistant API, and speaks responses.
- **Voice input and output**: The widget uses `SpeechRecognition` or `webkitSpeechRecognition` for voice input and `speechSynthesis` for spoken responses.
- **Short Gemini responses**: The backend builds a prompt from saved assistant and business fields, instructs the model to keep replies under 15 words, and calls the Gemini REST API.
- **Navigation commands**: Before calling Gemini, the backend checks simple navigation verbs and configured page keywords. Matching requests return an action and path for the widget to open.
- **Plan and usage tracking**: Free users have a stored request limit and message counter. Pro users receive an expiry date after verified billing.
- **Razorpay billing flow**: The client opens Razorpay Checkout, while the backend creates Razorpay orders and verifies payment signatures before upgrading the user plan.

## System Architecture

```mermaid
flowchart LR
    Visitor["Website visitor"] --> Widget["Embedded assistant.js widget"]
    Widget --> SpeechAPI["Browser SpeechRecognition and speechSynthesis"]
    Widget --> PublicAPI["Express public assistant routes"]

    User["Signed-in user"] --> ReactApp["React + Vite dashboard"]
    ReactApp --> Firebase["Firebase Google Auth"]
    ReactApp --> ProtectedAPI["Express protected API routes"]
    ReactApp --> RazorpayCheckout["Razorpay Checkout script"]

    ProtectedAPI --> JWT["JWT cookie auth middleware"]
    JWT --> MongoDB["MongoDB via Mongoose"]
    PublicAPI --> MongoDB
    PublicAPI --> Gemini["Gemini generateContent REST API"]
    ProtectedAPI --> RazorpayAPI["Razorpay Orders and signature verification"]
```

The repository is split into two application directories:

- `Client/`: Vite React app, dashboard pages, Firebase auth integration, public widget assets, and frontend build tooling.
- `Server/`: Express API, MongoDB models, JWT middleware, Gemini integration, Razorpay integration, and route controllers.

## Application Workflow

```mermaid
sequenceDiagram
    participant Owner as Site owner
    participant Client as React dashboard
    participant API as Express API
    participant DB as MongoDB
    participant Widget as Embedded widget
    participant Gemini as Gemini API

    Owner->>Client: Sign in with Google
    Client->>API: POST /api/auth/google
    API->>DB: Create or find user
    API-->>Client: User data + JWT cookie
    Owner->>Client: Save assistant settings
    Client->>API: POST /api/user/save-assistant
    API->>DB: Persist assistant configuration
    Client-->>Owner: Show script tag with user ID
    Widget->>API: GET /api/assistant/config/:userId
    API->>DB: Load public assistant config
    Widget->>Widget: Capture speech in browser
    Widget->>API: POST /api/assistant/ask
    API->>DB: Load user and plan data
    alt Navigation intent matches configured page
        API-->>Widget: Return navigation action and path
    else Normal question
        API->>Gemini: Generate short response
        Gemini-->>API: Text response
        API->>DB: Update status and free-plan usage
        API-->>Widget: Return AI response
    end
    Widget->>Widget: Speak response with speechSynthesis
```

## AI Implementation

SifraAI implements a direct LLM call, not a multi-agent or retrieval-augmented system.

The backend function `generateGeminiResponse` calls the Gemini `generateContent` REST endpoint for `gemini-3.5-flash`. It receives a generated prompt and the user's saved Gemini API key, posts the prompt to Gemini, extracts the first returned text part, and trims the response.

The assistant prompt is assembled in `Server/Controllers/assistant.controller.js` from these stored user fields:

- assistant name
- business name
- business type
- business description
- tone
- current visitor message

The prompt instructs the assistant to behave like a fast voice assistant, keep replies under 15 words, and avoid long explanations. The backend also updates `geminiStatus` to `active`, `invalid`, or `quota_exceeded` based on Gemini API outcomes.

Navigation support is implemented before the Gemini call. When `enableNavigation` is true, messages beginning with words such as `open`, `go`, `start`, `show`, `navigate`, or `take me` are matched against configured page keywords. If a page matches, the API returns `{ action: "navigate", path, response }` instead of asking Gemini.

There is no vector database, document retrieval, conversation memory, agent graph, tool execution framework, or model evaluation suite in the current repository.

## Technology Stack

| Layer | Technologies | Purpose |
|---|---|---|
| Frontend | React 19, Vite 8, React Router 7 | Dashboard, routing, protected pages, local UI state |
| Styling | Tailwind CSS 4 through `@tailwindcss/vite`, custom CSS | Dashboard styling and embeddable widget themes |
| Authentication | Firebase Auth, GoogleAuthProvider, JWT, cookies | Google sign-in on the client and backend session cookie |
| Backend API | Node.js ESM, Express 5, cookie-parser, CORS | REST endpoints for auth, user config, assistant, and billing |
| Database | MongoDB, Mongoose 9 | User, assistant configuration, usage, billing records |
| AI provider | Gemini REST API via `fetch` | Short assistant responses based on saved business context |
| Payments | Razorpay Checkout, Razorpay Node SDK, HMAC signature verification | Pro-plan order creation and payment verification |
| Browser APIs | SpeechRecognition, webkitSpeechRecognition, speechSynthesis | Voice input and spoken assistant responses |
| Tooling | npm, ESLint, nodemon | Dependency management, linting, backend dev reload |

## Repository Structure

```text
.
+-- Client/
|   +-- public/
|   |   +-- assistant.css
|   |   +-- assistant.js
|   |   +-- logo.png
|   |   +-- mic.svg
|   +-- src/
|   |   +-- Components/
|   |   |   +-- AssistantPreview.jsx
|   |   |   +-- Navbar.jsx
|   |   |   +-- ProtectedRoute.jsx
|   |   +-- pages/
|   |   |   +-- Billing.jsx
|   |   |   +-- Builder.jsx
|   |   |   +-- Home.jsx
|   |   |   +-- Login.jsx
|   |   +-- utils/firebase.js
|   |   +-- App.jsx
|   |   +-- App.css
|   |   +-- index.css
|   |   +-- main.jsx
|   +-- eslint.config.js
|   +-- index.html
|   +-- package-lock.json
|   +-- package.json
|   +-- vite.config.js
+-- Server/
|   +-- Configs/
|   |   +-- ConnectDB.js
|   |   +-- gemini.js
|   |   +-- razorpay.js
|   |   +-- token.js
|   +-- Controllers/
|   |   +-- assistant.controller.js
|   |   +-- auth.controller.js
|   |   +-- billing.controller.js
|   |   +-- user.controller.js
|   +-- Middleware/isAuth.js
|   +-- Models/
|   |   +-- billing.model.js
|   |   +-- user.model.js
|   +-- Routes/
|   |   +-- assistant.route.js
|   |   +-- auth.route.js
|   |   +-- billing.route.js
|   |   +-- user.route.js
|   +-- index.js
|   +-- package-lock.json
|   +-- package.json
+-- README.md
```

`Server/node_modules/` is currently tracked in Git, but it is a dependency directory rather than application source and is intentionally omitted from this tree.

## Installation

The lockfiles include dependencies that require Node.js 20.19.0 or newer, or Node.js 22.12.0 or newer. The local validation run used Node.js 22.21.0.

### Windows PowerShell

```powershell
git clone https://github.com/tusharg007/SifraAI.git
cd SifraAI

cd Server
npm install

cd ..\Client
npm install
```

### POSIX Shell

```bash
git clone https://github.com/tusharg007/SifraAI.git
cd SifraAI

cd Server
npm install

cd ../Client
npm install
```

## Environment Configuration

The repository does not currently include `.env.example` files. The variable names below are derived from source references only. Do not commit real `.env` files.

### Server `.env`

| Variable | Required | Purpose | Example format |
|---|---:|---|---|
| `PORT` | Yes | Express listen port. | `5000` |
| `MONGODB_URL` | Yes | MongoDB connection string used by Mongoose. | `mongodb+srv://...` or `mongodb://localhost:27017/sifraai` |
| `JWT_SECRET` | Yes | Secret used to sign and verify 7-day JWT cookies. | `long-random-string` |
| `RAZORPAY_KEY_ID` | Yes for billing | Razorpay key ID used by the server SDK. | `rzp_test_...` |
| `RAZORPAY_KEY_SECRET` | Yes for billing | Razorpay secret used for SDK initialization and HMAC payment verification. | `secret-value` |

### Client `.env`

| Variable | Required | Purpose | Example format |
|---|---:|---|---|
| `VITE_FIREBASE_API_KEY` | Yes | Firebase API key used by the React Firebase client configuration. | `AIza...` |
| `VITE_RAZORPAY_KEY_ID` | Yes for billing | Public Razorpay key used by Razorpay Checkout in the browser. | `rzp_test_...` |

Firebase `authDomain`, `projectId`, `storageBucket`, `messagingSenderId`, and `appId` are currently hard-coded in `Client/src/utils/firebase.js`. Backend and widget URLs are also hard-coded in client files.

## Running Locally

Start the backend first so the React client can reach the API.

### Backend

```powershell
cd Server
npm run dev
```

The backend starts `nodemon index.js`, listens on `PORT`, mounts the API routes, and connects to MongoDB after the HTTP server starts.

### Frontend

```powershell
cd Client
npm run dev
```

The frontend starts the Vite development server.

For local end-to-end development, the source currently needs URL changes because `Client/src/App.jsx`, `Client/public/assistant.js`, and server CORS settings point to hosted Render URLs rather than localhost values. Those source files were not changed for this README task.

## Usage

1. Open the React client and continue with Google.
2. Use the builder to enter assistant and business details.
3. Select one of the supported tones: `friendly`, `professional`, or `sales`.
4. Select one of the supported themes: `light`, `dark`, `glass`, or `neon`.
5. Add a Gemini API key.
6. Optionally add navigation pages with a page name, path, and comma-separated keywords.
7. Save the assistant.
8. Copy the generated script tag and add it before the closing `</body>` tag of a website.
9. In the embedded widget, press the microphone button and speak a question or navigation command.

Example navigation configuration:

| Page name | Path | Keywords |
|---|---|---|
| Pricing | `/pricing` | `pricing, plan, upgrade` |
| Contact | `/contact` | `contact, support, help` |

Example visitor phrases supported by the current navigation logic:

- `open pricing`
- `go contact`
- `show plans`

Example normal assistant question:

- `What services does this business offer?`

## API Reference

### Health

| Method | Route | Purpose | Auth |
|---|---|---|---|
| `GET` | `/` | Returns a basic server message. | None |

### Authentication

| Method | Route | Purpose | Request body | Response |
|---|---|---|---|---|
| `POST` | `/api/auth/google` | Creates or finds a user and sets the JWT cookie. | `{ "name": "...", "email": "..." }` | User document |
| `GET` | `/api/auth/logout` | Clears the JWT cookie. | None | Status message |

### User

| Method | Route | Purpose | Auth | Request body |
|---|---|---|---|---|
| `GET` | `/api/user/current-user` | Loads the authenticated user. | JWT cookie | None |
| `POST` | `/api/user/save-assistant` | Saves assistant configuration and marks setup complete. | JWT cookie | Assistant fields, Gemini key, and pages |

### Public Assistant

| Method | Route | Purpose | Auth | Request body |
|---|---|---|---|---|
| `GET` | `/api/assistant/config/:userId` | Returns assistant configuration without `geminiApiKey`. | None | None |
| `POST` | `/api/assistant/ask` | Handles navigation intent or asks Gemini. | None | `{ "message": "...", "userId": "...", "currentPath": "..." }` |

### Billing

| Method | Route | Purpose | Auth | Request body |
|---|---|---|---|---|
| `POST` | `/api/billing/order` | Creates a Razorpay order for the requested plan. | JWT cookie | `{ "plan": "pro" }` |
| `POST` | `/api/billing/verify` | Verifies Razorpay signature and upgrades the user to `pro`. | JWT cookie | Razorpay callback fields |

## Testing

There are no dedicated test scripts in the current `Client/package.json` or `Server/package.json`.

Validation commands available from the current repository:

```powershell
cd Client
npm run lint
npm run build
```

The backend does not define a test, lint, or build script. A runtime check requires valid server environment variables and external services.

## Deployment

There are no Docker, Vercel, Render, or CI deployment configuration files in the repository.

The source contains hosted Render URLs in:

- `Client/src/App.jsx`
- `Client/public/assistant.js`
- `Server/index.js`

Those URLs indicate the application is configured to call hosted frontend/backend origins, but this README does not claim that any deployment is currently live or healthy.

## Security and Data Handling

- `.env` files are ignored by the client and server `.gitignore` files.
- The backend signs JWT cookies with `JWT_SECRET` and verifies them in `isAuth`.
- Protected user and billing routes require a valid JWT cookie.
- The public assistant config endpoint excludes `geminiApiKey` with `.select("-geminiApiKey")`.
- Gemini API errors update the user's `geminiStatus` to help identify invalid keys or quota issues.
- Razorpay payment verification uses an HMAC SHA-256 signature check before updating the plan.
- Free-plan usage is tracked with `totalMessages` and `requestLimit`.

Current security limitations:

- The auth cookie is configured with `httpOnly: false`, so client-side scripts can read it.
- The public assistant ask endpoint accepts `userId` without additional origin or tenant verification.
- User-provided Gemini API keys are stored directly in MongoDB; there is no encryption layer in the current code.
- There is no rate limiting middleware.
- There is no request schema validation library.
- CORS origins and hosted URLs are hard-coded rather than environment-driven.
- `Client/index.html` includes a hard-coded assistant embed script for a specific user ID.

## Known Limitations

- No automated tests are defined.
- No root-level deployment configuration or CI workflow is present.
- No `.env.example` files are present.
- No root `LICENSE` file is present.
- `Server/node_modules/` is tracked in Git.
- Backend startup depends on required environment variables, but the app does not validate them before listening.
- `user.plan === "free"` is used in the pro-expiry branch where assignment appears intended, so expired pro users may not be downgraded as expected.
- The widget sends no `currentPath`, while the backend can compare `req.body.currentPath` for already-open navigation behavior.
- Browser speech recognition support varies by browser.
- The widget speech synthesis language is currently set to `hi-IN`, while recognition is set to `en-US`.

## Roadmap

- Add `.env.example` files for client and server configuration.
- Move hosted URLs and CORS origins into environment variables.
- Add request validation for auth, assistant, billing, and public widget endpoints.
- Add backend tests for auth, assistant configuration, navigation matching, and billing verification.
- Add frontend tests for protected routing, builder validation, and billing behavior.
- Add rate limiting for public assistant routes.
- Encrypt stored user Gemini API keys.
- Remove tracked dependency folders from version control.
- Add deployment configuration after the intended hosting target is finalized.
