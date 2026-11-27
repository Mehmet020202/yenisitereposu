"use strict";

const { initializeApp, cert, getApps } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { getDatabase } = require("firebase-admin/database");

/**
 * Gets or initializes a Firebase Admin app.
 */
function getAdminApp(config = {}) {
  const existingApps = getApps();
  if (existingApps.length > 0) {
    return existingApps[0];
  }
  return initializeApp({
    credential: cert({
      projectId: config.projectId,
      clientEmail: config.clientEmail,
      privateKey: config.privateKey
    }),
    databaseURL: config.databaseURL
  });
}

/**
 * Transfers root admin privileges to a new UID:
 * 1. Validates new UID format.
 * 2. Safely reads current rootAdminUid from RTDB (or uses explicit previousUid if provided).
 * 3. Checks for redundant operation (same UID already has admin: true).
 * 4. Ensures new user exists in Firebase Auth before making changes.
 * 5. Assigns { ...currentClaims, admin: true } on new UID.
 * 6. Updates RTDB admins/rootAdminUid (and records previousRootAdminUid).
 * 7. If previousRootUid exists and differs from newUid:
 *    - Reads old user claims, preserves non-admin claims, deletes `admin`.
 *    - Sets updated claims on old user.
 *    - Revokes refresh tokens on old user to invalidate active sessions.
 * 8. Handles partial failure scenarios and logs all steps.
 *
 * @param {string} newUid - The UID of the new root administrator.
 * @param {object} options - Configuration and dependency injection options.
 * @returns {Promise<object>} Status report of the transfer operation.
 */
async function transferRootAdmin(newUid, options = {}) {
  const logger = options.logger || console;
  const auth = options.auth;
  const db = options.db;
  const explicitOldUid = options.previousUid || options.oldUid || null;
  const syncRtdb = options.syncRtdb !== false;

  if (!newUid || typeof newUid !== "string" || newUid.trim().length < 10) {
    throw new Error("Invalid new UID. UID must be a non-empty string with length >= 10.");
  }
  newUid = newUid.trim();

  logger.log(`[RootAdminTransfer] Starting transfer check for new UID: ${newUid}`);

  // 1. Safely read current rootAdminUid from RTDB if not explicitly provided
  let currentRootUid = explicitOldUid;
  if (!currentRootUid && db) {
    try {
      const snap = await db.ref("admins/rootAdminUid").once("value");
      currentRootUid = snap ? snap.val() : null;
      logger.log(`[RootAdminTransfer] Current rootAdminUid in RTDB: ${currentRootUid || "(none)"}`);
    } catch (err) {
      logger.warn(`[RootAdminTransfer] Warning: Failed to read admins/rootAdminUid from RTDB: ${err.message}`);
    }
  }

  // 2. Fetch new user record from Auth to verify existence
  let newUser;
  try {
    newUser = await auth.getUser(newUid);
    logger.log(`[RootAdminTransfer] Target user verified in Firebase Auth: ${newUser.uid} (${newUser.email || "no email"})`);
  } catch (err) {
    throw new Error(`Target user ${newUid} does not exist in Firebase Auth: ${err.message}`);
  }

  const newClaims = Object.assign({}, newUser.customClaims || {});
  const isSameUid = currentRootUid === newUid;
  const alreadyHasAdminClaim = newClaims.admin === true;

  // 3. Check for redundant operation
  if (isSameUid && alreadyHasAdminClaim) {
    logger.log(`[RootAdminTransfer] UID ${newUid} is already the root admin with active admin claim. No changes needed.`);
    return {
      status: "no_change",
      newUid,
      previousRootUid: currentRootUid,
      claims: newClaims
    };
  }

  // 4. Assign admin claim to new root user, preserving other custom claims
  newClaims.admin = true;
  await auth.setCustomUserClaims(newUid, newClaims);
  const preservedNewKeys = Object.keys(newClaims).filter((k) => k !== "admin");
  logger.log(`[RootAdminTransfer] Assigned { admin: true } claim to ${newUid}. Preserved other claims: [${preservedNewKeys.join(", ")}]`);

  // 5. Update RTDB rootAdminUid if requested and different
  if (syncRtdb && db && currentRootUid !== newUid) {
    try {
      await db.ref("admins").update({
        rootAdminUid: newUid,
        previousRootAdminUid: currentRootUid || null,
        lastClaimUpdatedAt: Date.now()
      });
      logger.log(`[RootAdminTransfer] Updated RTDB admins/rootAdminUid to ${newUid}`);
    } catch (err) {
      logger.error(`[RootAdminTransfer] Failed to update RTDB admins/rootAdminUid: ${err.message}`);
      throw new Error(`Auth claim granted to ${newUid}, but failed to update RTDB: ${err.message}`);
    }
  }

  // 6. Revoke admin claim from old root user if different
  let oldRevocationStatus = "none";
  let oldRevocationError = null;

  if (currentRootUid && currentRootUid !== newUid) {
    logger.log(`[RootAdminTransfer] Revoking admin claim from previous root admin: ${currentRootUid}`);
    try {
      let oldUser = null;
      try {
        oldUser = await auth.getUser(currentRootUid);
      } catch (userErr) {
        if (userErr.code === "auth/user-not-found" || (userErr.message && userErr.message.includes("no user record"))) {
          logger.warn(`[RootAdminTransfer] Previous root admin ${currentRootUid} not found in Auth (already deleted).`);
          oldRevocationStatus = "user_not_found";
        } else {
          throw userErr;
        }
      }

      if (oldUser) {
        const oldClaims = Object.assign({}, oldUser.customClaims || {});
        if (oldClaims.admin) {
          delete oldClaims.admin;
          await auth.setCustomUserClaims(currentRootUid, oldClaims);
          const preservedOldKeys = Object.keys(oldClaims);
          logger.log(`[RootAdminTransfer] Removed admin claim from ${currentRootUid}. Remaining claims: [${preservedOldKeys.join(", ")}]`);
        } else {
          logger.log(`[RootAdminTransfer] Previous root admin ${currentRootUid} did not possess admin claim.`);
        }

        // Revoke active refresh tokens so existing ID tokens must be refreshed and rejected
        if (typeof auth.revokeRefreshTokens === "function") {
          await auth.revokeRefreshTokens(currentRootUid);
          logger.log(`[RootAdminTransfer] Revoked refresh tokens for ${currentRootUid}. Active sessions invalidated.`);
        }
        oldRevocationStatus = "revoked";
      }
    } catch (err) {
      oldRevocationStatus = "failed";
      oldRevocationError = err.message;
      logger.error(`[RootAdminTransfer] CRITICAL: Failed to revoke admin claim from previous UID ${currentRootUid}: ${err.message}`);
    }
  }

  const result = {
    status: oldRevocationStatus === "failed" ? "partial_success" : "success",
    newUid,
    previousRootUid: currentRootUid || null,
    oldRevocationStatus,
    oldRevocationError,
    timestamp: Date.now()
  };

  if (result.status === "partial_success") {
    logger.warn(`[RootAdminTransfer] Root admin transfer completed with warnings: previous admin claim could not be revoked: ${oldRevocationError}`);
  } else {
    logger.log(`[RootAdminTransfer] Root admin transfer completed successfully.`);
  }

  return result;
}

async function main() {
  const uid = process.argv[2];
  const previousUid = process.argv[3];
  if (!uid) {
    throw new Error("Usage: node set-admin-claim.js <firebase-auth-uid> [previous-uid]");
  }
  const projectId = process.env.FB_PROJECT_ID;
  const databaseURL = process.env.FB_DATABASE_URL;
  const clientEmail = process.env.FB_CLIENT_EMAIL;
  const privateKey = (process.env.FB_PRIVATE_KEY || "").replace(/\\n/g, "\n");
  if (!projectId || !databaseURL || !clientEmail || !privateKey) {
    throw new Error("FB_PROJECT_ID, FB_DATABASE_URL, FB_CLIENT_EMAIL and FB_PRIVATE_KEY are required");
  }

  const app = getAdminApp({ projectId, databaseURL, clientEmail, privateKey });
  const auth = getAuth(app);
  const db = getDatabase(app);

  const res = await transferRootAdmin(uid, { auth, db, previousUid, logger: console });
  console.log("Transfer result:\n" + JSON.stringify(res, null, 2));
}

if (require.main === module) {
  main().catch((error) => {
    console.error("Could not set Storage admin claim: " + error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  transferRootAdmin,
  getAdminApp
};

