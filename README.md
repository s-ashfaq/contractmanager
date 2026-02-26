# 🏥 MediContract Pro

**B2B Healthcare Contract Management SaaS**  
Built with Next.js · Tailwind CSS · Express · Firebase · RBAC

---

## Tech Stack

| Layer | Technology |
|-------|-----------|
| Frontend | Next.js 14, React 18, Tailwind CSS |
| Backend | Node.js, Express 4 |
| Database | Firebase Firestore |
| Auth | Firebase Authentication (custom claims for RBAC) |
| Security | Helmet, CORS, Firestore Security Rules |

---

## Project Structure

```
medicontract-pro/
├── app.html                  # ← Standalone demo (open this first!)
├── server.js                 # Express backend API
├── firestore.rules           # Firestore security rules
├── firebase/
│   └── config.js             # Firebase client SDK setup
├── .env.example              # Environment variables template
├── package.json
└── README.md
```

---

## Quick Start

### 1. Firebase Setup

1. Create a project at [console.firebase.google.com](https://console.firebase.google.com)
2. Enable **Authentication** → Email/Password
3. Enable **Firestore Database** (production mode)
4. Go to **Project Settings → Service Accounts** → Generate new private key
5. Save as `firebase-service-account.json` in the project root

### 2. Environment Variables

```bash
cp .env.example .env.local
# Fill in your Firebase config values
```

### 3. Install & Run

```bash
npm install

# Run frontend + backend together
npm run dev

# Or separately:
npm run dev:frontend   # http://localhost:3000
npm run dev:backend    # http://localhost:4000
```

### 4. Deploy Firestore Rules

```bash
npm install -g firebase-tools
firebase login
firebase deploy --only firestore:rules
```

---

## Role-Based Access Control (RBAC)

### How It Works

```
User logs in with Firebase Auth
        ↓
Backend verifies ID token (Firebase Admin SDK)
        ↓
Custom claim 'role' is read from the token
        ↓
Express middleware (requireRole) enforces access
        ↓
Firestore Security Rules provide a second layer of defense
```

### Roles & Permissions

| Permission | Admin | Contract Manager |
|-----------|:-----:|:----------------:|
| View contracts | ✅ | ✅ |
| Create contracts | ✅ | ✅ |
| Submit for review | ✅ | ✅ |
| Approve contracts | ✅ | ❌ |
| Delete contracts | ✅ | ❌ |
| Manage users | ✅ | ❌ |
| View audit log | ✅ | ✅ |
| Export reports | ✅ | ✅ |

### Assigning Roles

Roles are set as Firebase Auth **custom claims** via the backend:

```bash
# Example: assign admin role
POST /api/auth/set-role
Authorization: Bearer <admin-id-token>
{
  "targetUid": "uid-of-user",
  "role": "admin"  # or "manager"
}
```

---

## API Reference

### Authentication
All routes require `Authorization: Bearer <firebase-id-token>` header.

### Endpoints

```
GET    /api/health                    Public health check
POST   /api/auth/set-role             Admin: assign role to user
GET    /api/contracts                 List contracts (+ ?status= ?type=)
GET    /api/contracts/:id             Get single contract
POST   /api/contracts                 Create contract
PUT    /api/contracts/:id             Update contract
POST   /api/contracts/:id/approve     Admin: approve contract
DELETE /api/contracts/:id             Admin: delete contract
GET    /api/users                     Admin: list all users
GET    /api/analytics/stats           Dashboard statistics
GET    /api/audit                     Admin: audit log
```

---

## Firestore Schema

```
/contracts/{id}
  vendor: string
  type: "procurement" | "service" | "clinical" | "saas" | "compliance"
  value: number
  startDate: string (ISO)
  expiryDate: string (ISO)
  status: "draft" | "pending" | "review" | "active" | "expired"
  createdBy: uid
  approvedBy: uid (optional)
  timestamps...

/users/{uid}
  role: "admin" | "manager"
  department: string
  displayName: string

/auditLog/{id}
  uid: string
  action: string
  resource: string
  meta: object
  timestamp: Timestamp
```

---

## Demo

Open `app.html` directly in your browser for a fully interactive demo of the UI with mock data. No Firebase connection required for the demo.

---

## HIPAA Considerations

- All data in transit encrypted via HTTPS/TLS
- Firebase at-rest encryption by default
- Audit log tracks all create/update/delete/approve actions
- Role separation ensures least-privilege access
- Session tokens expire and require re-authentication for role changes
