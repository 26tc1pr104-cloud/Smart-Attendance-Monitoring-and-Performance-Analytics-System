// SmartTrack server – no packages needed, just: node server.js
// Serves index.html and keeps ONE shared attendance state so a teacher
// device and many student devices can work at the same time.

const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");

const PORT = process.env.PORT || 3000;
const SESSION_MS = 60 * 1000;
const STUDENT_COUNT = 76; // number of students in index.html

let state = {
  attendanceSession: null, // { token, expiresAt }
  todaysAttendance: {}, // studentId -> { method, status, confidence? }
  pendingReviews: [], // { studentId, confidence }
  activityLog: [], // { t, studentId, text } newest first
  sentAlerts: {}, // studentId -> true
};

const log = (studentId, text) =>
  state.activityLog.unshift({ t: Date.now(), studentId, text });

const sessionIsActive = () =>
  !!state.attendanceSession && Date.now() <= state.attendanceSession.expiresAt;

function parseQrPayload(text) {
  try {
    const data = JSON.parse(text);
    if (data && data.app === "smarttrack" && data.token) return data;
  } catch (error) {}
  return { token: String(text || "").trim().toUpperCase() };
}

function startSession() {
  state = {
    ...state,
    attendanceSession: {
      token: Math.random().toString(36).slice(2, 8).toUpperCase(),
      expiresAt: Date.now() + SESSION_MS,
    },
    todaysAttendance: {},
    pendingReviews: [],
    activityLog: [],
  };
}

// Returns [status, message] – same wording the page showed before.
function handleScan({ studentId, method, code, confidence }) {
  studentId = Number(studentId);
  if (!Number.isInteger(studentId) || studentId < 1 || studentId > STUDENT_COUNT) {
    return ["danger", "Unknown student."];
  }
  if (!state.attendanceSession) return ["danger", "No active session."];
  if (!sessionIsActive()) {
    return [
      "danger",
      method === "qr" ? "Rejected: QR code expired." : "Rejected: session expired.",
    ];
  }

  if (method === "qr") {
    const payload = parseQrPayload(code);
    if (payload.token !== state.attendanceSession.token) {
      return ["danger", "Rejected: wrong code."];
    }
    if (state.todaysAttendance[studentId]) {
      return ["warning", "Duplicate: attendance already marked."];
    }
    state.todaysAttendance[studentId] = { method: "QR", status: "Accepted" };
    log(studentId, "QR – Accepted");
    return ["success", "Attendance marked via QR."];
  }

  if (method === "face") {
    confidence = Number(confidence);
    if (!Number.isFinite(confidence)) return ["danger", "Bad face score."];
    if (state.todaysAttendance[studentId]) {
      return ["warning", "Duplicate: attendance already marked."];
    }
    if (confidence < 50) {
      log(null, "Unknown face rejected");
      return ["danger", "Unknown face – rejected."];
    }
    if (confidence < 85) {
      state.pendingReviews.push({ studentId, confidence });
      state.todaysAttendance[studentId] = { method: "Face", status: "Under review" };
      log(studentId, "Face – Under review");
      return [
        "warning",
        `Low confidence (${confidence}%). Sent to teacher for review.`,
      ];
    }
    state.todaysAttendance[studentId] = { method: "Face", status: "Accepted" };
    log(studentId, "Face – Accepted");
    return ["success", `Face matched (${confidence}%). Attendance marked.`];
  }

  return ["danger", "Unknown scan method."];
}

function handleReview({ studentId, accepted }) {
  studentId = Number(studentId);
  const index = state.pendingReviews.findIndex((r) => r.studentId === studentId);
  if (index === -1) return;
  state.pendingReviews.splice(index, 1);
  if (accepted) {
    if (state.todaysAttendance[studentId]) {
      state.todaysAttendance[studentId].status = "Accepted";
    }
  } else {
    delete state.todaysAttendance[studentId];
  }
  log(studentId, accepted ? "Review accepted" : "Review rejected");
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

function sendJson(res, data, code = 200) {
  res.writeHead(code, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 1e5) req.destroy();
    });
    req.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (error) {
        resolve({});
      }
    });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");

  if (req.method === "GET" && url.pathname === "/api/state") {
    return sendJson(res, { ...state, serverTime: Date.now() });
  }

  if (req.method === "POST" && url.pathname.startsWith("/api/")) {
    const body = await readBody(req);

    if (url.pathname === "/api/session/start") {
      startSession();
      return sendJson(res, { ...state, serverTime: Date.now() });
    }
    if (url.pathname === "/api/scan") {
      return sendJson(res, { result: handleScan(body) });
    }
    if (url.pathname === "/api/review") {
      handleReview(body);
      return sendJson(res, { ...state, serverTime: Date.now() });
    }
    if (url.pathname === "/api/alert") {
      const id = Number(body.studentId);
      if (Number.isInteger(id)) state.sentAlerts[id] = true;
      return sendJson(res, { ...state, serverTime: Date.now() });
    }
    return sendJson(res, { error: "Not found" }, 404);
  }

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    return fs.readFile(path.join(__dirname, "index.html"), (error, html) => {
      if (error) {
        res.writeHead(500);
        return res.end("index.html not found next to server.js");
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
    });
  }

  res.writeHead(404);
  res.end("Not found");
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`\nSmartTrack running on port ${PORT}\n`);
  console.log(`  This computer : http://localhost:${PORT}`);
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const a of addresses || []) {
      if (a.family === "IPv4" && !a.internal) {
        console.log(`  Same Wi-Fi    : http://${a.address}:${PORT}`);
      }
    }
  }
  console.log(
    "\nNote: phones only allow the camera on https:// pages (or localhost).",
  );
  console.log("See the instructions for a free https link.\n");
});
