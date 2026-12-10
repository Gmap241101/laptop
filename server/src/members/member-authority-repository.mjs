import { createHash, randomUUID } from 'node:crypto';
import { enqueueUserMail, memberMailValues } from '../mail/mail-user-event-bridge.mjs';

const stableValue = (value) => {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]));
  return value;
};
export const hashPayload = (value) => createHash('sha256').update(JSON.stringify(stableValue(value))).digest('hex');


const mapMemberAccountRow = (row) => row ? Object.freeze({
  appUserId: row.app_user_id ? String(row.app_user_id) : '',
  firebaseUid: row.firebase_uid || '',
  uid: row.firebase_uid || row.uid || '',
  email: row.email || '',
  maskedEmail: row.masked_email || '',
  name: row.name || '',
  team: row.team || '',
  phone: row.phone || '',
  status: row.status || '',
  directoryMemberId: row.directory_member_id || '',
  directoryVerifiedVersion: Number(row.directory_verified_version || 0),
  directoryOverrideByAdmin: Boolean(row.directory_override_by_admin),
  profileRequiredReason: row.profile_required_reason || '',
  rejoinedAccount: Boolean(row.rejoined_account),
  termsConsentRevision: Number(row.terms_consent_revision || 0),
  termsConsentPolicyVersion: Number(row.terms_consent_policy_version || 0),
  identityKey: row.identity_key || '',
  recoveryKey: row.recovery_key || '',
  previousAccountUids: Array.isArray(row.previous_account_uids) ? row.previous_account_uids : [],
  authorityMode: row.authority_mode || '',
  mirrorState: row.mirror_state || '',
  lastMutationId: row.last_mutation_id || '',
  syncedAt: row.synced_at || null,
  createdAt: row.created_at || null,
  updatedAt: row.updated_at || null,
}) : null;

const mapMemberRentalHistoryRow = (row) => row ? Object.freeze({
  id: row.request_id || '',
  requesterUid: row.firebase_uid || '',
  requesterEmail: row.requester_email || '',
  requesterName: row.requester_name || '',
  requesterTeam: row.requester_team || '',
  laptopId: row.laptop_id || '',
  assetCategory: row.asset_category || '',
  assetNo: row.asset_no || '',
  startDate: row.start_date || '',
  dueDate: row.due_date || '',
  purpose: row.purpose || '',
  status: row.status || '',
  requestedAt: row.requested_at_text || '',
  returnedAt: row.returned_at || null,
  actualReturnDate: row.actual_return_date || '',
  overdueDaysAtReturn: Number(row.overdue_days_at_return || 0),
  createdAt: row.source_created_at || row.created_at || null,
  updatedAt: row.source_updated_at || row.updated_at || null,
}) : null;

const memberProjection = (profile = {}) => ({
  uid: profile.uid || profile.firebaseUid || '',
  email: profile.email || '',
  maskedEmail: profile.maskedEmail || '',
  name: profile.name || '',
  team: profile.team || '',
  phone: profile.phone || '',
  status: profile.status || '',
  directoryMemberId: profile.directoryMemberId || '',
  directoryVerifiedVersion: Number(profile.directoryVerifiedVersion || 0),
  directoryOverrideByAdmin: Boolean(profile.directoryOverrideByAdmin),
  profileRequiredReason: profile.profileRequiredReason || '',
  rejoinedAccount: Boolean(profile.rejoinedAccount),
  termsConsentRevision: Number(profile.termsConsentRevision || 0),
  termsConsentPolicyVersion: Number(profile.termsConsentPolicyVersion || 0),
  identityKey: profile.identityKey || '',
  recoveryKey: profile.recoveryKey || '',
  previousAccountUids: Array.isArray(profile.previousAccountUids) ? profile.previousAccountUids : [],
});

export const createMemberAuthorityRepository = (pool) => {
  if (!pool || typeof pool.connect !== 'function') throw new TypeError('PostgreSQL pool.connect() is required.');

  const withTransaction = async (fn) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { client.release(); }
  };

  return Object.freeze({
    async findByFirebaseUid(firebaseUid) {
      const result = await pool.query(
        `SELECT app_user_id, firebase_uid, firebase_uid AS uid, email, masked_email, name, team, phone, status,
                directory_member_id, directory_verified_version, directory_override_by_admin, profile_required_reason,
                rejoined_account, terms_consent_revision, terms_consent_policy_version,
                identity_key, recovery_key, previous_account_uids, source_hash,
                authority_mode, mirror_state, last_mutation_id, synced_at, created_at, updated_at
           FROM app_member_accounts WHERE firebase_uid = $1`,
        [firebaseUid],
      );
      return mapMemberAccountRow(result.rows[0]);
    },

    async findByAppUserId(appUserId) {
      const result = await pool.query(
        `SELECT app_user_id, firebase_uid, firebase_uid AS uid, email, masked_email, name, team, phone, status,
                directory_member_id, directory_verified_version, directory_override_by_admin, profile_required_reason,
                rejoined_account, terms_consent_revision, terms_consent_policy_version,
                identity_key, recovery_key, previous_account_uids, source_hash,
                authority_mode, mirror_state, last_mutation_id, synced_at, created_at, updated_at
           FROM app_member_accounts WHERE app_user_id = $1
           ORDER BY updated_at DESC, firebase_uid
           LIMIT 1`,
        [appUserId],
      );
      return mapMemberAccountRow(result.rows[0]);
    },


    async getDirectoryBootstrapState() {
      const result = await pool.query(
        `SELECT value FROM app_runtime_metadata WHERE key = 'phase31_member_directory_bootstrap' LIMIT 1`,
      );
      const value = result.rows[0]?.value;
      return value && typeof value === 'object' ? value : null;
    },

    async replaceDirectoryEntries(entries = [], {
      source = 'firestore-bootstrap',
      version = 0,
      teams = null,
      settings = null,
      actorClerkUserId = '',
    } = {}) {
      const normalized = (Array.isArray(entries) ? entries : []).map((entry, index) => ({
        identityKey: String(entry?.identityKey || '').trim(),
        directoryMemberId: String(entry?.directoryMemberId || '').trim(),
        name: String(entry?.name || '').normalize('NFKC').trim(),
        team: String(entry?.team || '').normalize('NFKC').trim().replace(/\s+/g, ' '),
        sortOrder: Number.isFinite(Number(entry?.sortOrder)) ? Math.trunc(Number(entry.sortOrder)) : index,
        enabled: entry?.enabled !== false,
        sourceUpdatedAt: entry?.sourceUpdatedAt || null,
      })).filter((entry) => entry.identityKey);
      const shouldUpdateOrganizationConfig = Array.isArray(teams) && settings && typeof settings === 'object' && !Array.isArray(settings);
      const normalizedTeams = shouldUpdateOrganizationConfig
        ? teams.map((team) => String(team || '').normalize('NFKC').trim()).filter(Boolean)
        : [];
      return withTransaction(async (client) => {
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['phase31-member-directory']);
        if (shouldUpdateOrganizationConfig) {
          await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['phase24-site-content:rental-config']);
        }
        await client.query(`DELETE FROM app_member_directory_entries`);
        for (const entry of normalized) {
          await client.query(
            `INSERT INTO app_member_directory_entries (
               identity_key,directory_member_id,name,team,sort_order,enabled,source_updated_at,synced_at,updated_at
             ) VALUES ($1,$2,$3,$4,$5,$6,$7::timestamptz,NOW(),NOW())`,
            [entry.identityKey, entry.directoryMemberId, entry.name, entry.team, entry.sortOrder, entry.enabled, entry.sourceUpdatedAt],
          );
        }
        const state = {
          completed: true,
          source,
          target: 'postgresql',
          version: Math.max(0, Number(version || 0)),
          documentCount: normalized.length,
          completedAt: new Date().toISOString(),
        };
        await client.query(
          `INSERT INTO app_runtime_metadata (key,value,updated_at)
           VALUES ('phase31_member_directory_bootstrap',$1::jsonb,NOW())
           ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=NOW()`,
          [JSON.stringify(state)],
        );

        if (shouldUpdateOrganizationConfig) {
          const configResult = await client.query(
            `SELECT payload
               FROM app_site_content_documents
              WHERE domain='rental-config' AND document_key='rentalSystem/publicConfig'
              FOR UPDATE`,
          );
          const currentPayload = configResult.rows[0]?.payload;
          if (!currentPayload || typeof currentPayload !== 'object') {
            const error = new Error('PostgreSQL rental public configuration is missing.');
            error.code = 'member_directory_rental_config_missing';
            error.status = 409;
            throw error;
          }
          const currentSettings = currentPayload?.settings && typeof currentPayload.settings === 'object' && !Array.isArray(currentPayload.settings)
            ? currentPayload.settings
            : {};
          const nextPublicConfig = {
            ...currentPayload,
            teams: normalizedTeams,
            settings: { ...currentSettings, ...settings },
            updatedAt: new Date().toISOString(),
          };
          await client.query(
            `UPDATE app_site_content_documents
                SET payload=$1::jsonb,
                    source_mode='postgresql-admin-member-directory',
                    synced_at=NOW(),
                    updated_at=NOW()
              WHERE domain='rental-config' AND document_key='rentalSystem/publicConfig'`,
            [JSON.stringify(nextPublicConfig)],
          );
        }

        return Object.freeze({ ...state, organizationConfigUpdated: shouldUpdateOrganizationConfig });
      });
    },

    async listDirectoryEntries() {
      const result = await pool.query(
        `SELECT identity_key,directory_member_id,name,team,sort_order,enabled,source_updated_at,synced_at
           FROM app_member_directory_entries
          ORDER BY sort_order, name, team, identity_key`,
      );
      return Object.freeze(result.rows.map((row) => Object.freeze({
        identityKey: row.identity_key || '',
        directoryMemberId: row.directory_member_id || '',
        name: row.name || '',
        team: row.team || '',
        sortOrder: Number(row.sort_order || 0),
        enabled: row.enabled !== false,
        sourceUpdatedAt: row.source_updated_at || null,
        syncedAt: row.synced_at || null,
      })));
    },

    async findDirectoryEntryByIdentityKey(identityKey) {
      const result = await pool.query(
        `SELECT identity_key,directory_member_id,name,team,sort_order,enabled,source_updated_at,synced_at
           FROM app_member_directory_entries
          WHERE identity_key=$1
          LIMIT 1`,
        [String(identityKey || '').trim()],
      );
      const row = result.rows[0];
      return row ? Object.freeze({
        identityKey: row.identity_key,
        directoryMemberId: row.directory_member_id || '',
        name: row.name || '',
        team: row.team || '',
        sortOrder: Number(row.sort_order || 0),
        enabled: row.enabled !== false,
        sourceUpdatedAt: row.source_updated_at || null,
        syncedAt: row.synced_at || null,
      }) : null;
    },

    async findActiveIdentityOwner(identityKey, excludeFirebaseUid = '') {
      const key = String(identityKey || '').trim();
      if (!key) return null;
      const result = await pool.query(
        `SELECT firebase_uid,status,name,team,identity_key
           FROM app_member_accounts
          WHERE identity_key=$1
            AND status <> 'retired'
            AND ($2='' OR firebase_uid <> $2)
          ORDER BY authoritative_updated_at DESC NULLS LAST, updated_at DESC
          LIMIT 1`,
        [key, String(excludeFirebaseUid || '').trim()],
      );
      return result.rows[0] ? Object.freeze({
        firebaseUid: result.rows[0].firebase_uid,
        status: result.rows[0].status || '',
        name: result.rows[0].name || '',
        team: result.rows[0].team || '',
        identityKey: result.rows[0].identity_key || '',
      }) : null;
    },

    async listMembers({ status = 'all', search = '', page = 1, pageSize = 10 } = {}) {
      const normalizedStatus = String(status || 'all').trim();
      const normalizedSearch = String(search || '').trim().toLowerCase();
      const safePage = Math.max(1, Number(page) || 1);
      const safePageSize = Math.min(100, Math.max(1, Number(pageSize) || 10));
      const conditions = [];
      const values = [];
      if (normalizedStatus === 'current') {
        conditions.push(`status <> 'retired'`);
      } else if (normalizedStatus && normalizedStatus !== 'all') {
        values.push(normalizedStatus);
        conditions.push(`status = $${values.length}`);
      }
      if (normalizedSearch) {
        values.push(`%${normalizedSearch}%`);
        const ref = `$${values.length}`;
        conditions.push(`(lower(name) LIKE ${ref} OR lower(email) LIKE ${ref} OR lower(team) LIKE ${ref} OR lower(phone) LIKE ${ref} OR lower(firebase_uid) LIKE ${ref})`);
      }
      const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
      const countResult = await pool.query(`SELECT COUNT(*)::bigint AS count FROM app_member_accounts ${whereClause}`, values);
      const totalCount = Number(countResult.rows[0]?.count || 0);
      const offset = (safePage - 1) * safePageSize;
      const queryValues = [...values, safePageSize + 1, offset];
      const limitRef = `$${values.length + 1}`;
      const offsetRef = `$${values.length + 2}`;
      const result = await pool.query(
        `SELECT app_user_id, firebase_uid, firebase_uid AS uid, email, masked_email, name, team, phone, status,
                directory_member_id, directory_verified_version, directory_override_by_admin, profile_required_reason,
                rejoined_account, terms_consent_revision, terms_consent_policy_version,
                identity_key, recovery_key, previous_account_uids, source_hash,
                authority_mode, mirror_state, last_mutation_id, synced_at, created_at, updated_at
           FROM app_member_accounts
           ${whereClause}
          ORDER BY COALESCE(authoritative_updated_at, updated_at, created_at) DESC, firebase_uid
          LIMIT ${limitRef} OFFSET ${offsetRef}`,
        queryValues,
      );
      const rows = result.rows.map(mapMemberAccountRow);
      return Object.freeze({
        source: 'postgresql',
        accounts: rows.slice(0, safePageSize),
        page: safePage,
        pageSize: safePageSize,
        totalCount,
        hasNextPage: rows.length > safePageSize,
      });
    },


    async listMembersForDirectoryAudit() {
      const result = await pool.query(
        `SELECT app_user_id, firebase_uid, firebase_uid AS uid, email, masked_email, name, team, phone, status,
                directory_member_id, directory_verified_version, directory_override_by_admin, profile_required_reason,
                rejoined_account, terms_consent_revision, terms_consent_policy_version,
                identity_key, recovery_key, previous_account_uids, source_hash,
                authority_mode, mirror_state, last_mutation_id, synced_at, created_at, updated_at
           FROM app_member_accounts
          ORDER BY COALESCE(authoritative_updated_at, updated_at, created_at) DESC, firebase_uid`,
      );
      return Object.freeze(result.rows.map(mapMemberAccountRow));
    },

    async getStatusCounts() {
      const result = await pool.query(
        `SELECT status, COUNT(*)::bigint AS count
           FROM app_member_accounts
          GROUP BY status`,
      );
      const counts = { pending: 0, active: 0, profileRequired: 0, blocked: 0, retired: 0 };
      for (const row of result.rows) {
        const count = Number(row.count || 0);
        if (row.status === 'pending') counts.pending = count;
        else if (row.status === 'active') counts.active = count;
        else if (row.status === 'profileRequired') counts.profileRequired = count;
        else if (row.status === 'blocked') counts.blocked = count;
        else if (row.status === 'retired') counts.retired = count;
      }
      return Object.freeze(counts);
    },

    async countBlockingRentalRequestsForUids(firebaseUids = []) {
      const uids = Array.from(new Set((Array.isArray(firebaseUids) ? firebaseUids : []).map((value) => String(value || '').trim()).filter(Boolean)));
      if (!uids.length) return 0;
      const result = await pool.query(
        `SELECT COUNT(*)::bigint AS count
           FROM app_rental_requests
          WHERE firebase_uid = ANY($1::text[])
            AND status IN ('신청중','보류','대여중')`,
        [uids],
      );
      return Number(result.rows[0]?.count || 0);
    },

    async listRentalHistoryForUids(firebaseUids = []) {
      const uids = Array.from(new Set(
        (Array.isArray(firebaseUids) ? firebaseUids : [])
          .map((value) => String(value || '').trim())
          .filter(Boolean)
      ));
      if (!uids.length) return Object.freeze([]);
      const result = await pool.query(
        `SELECT request.request_id, request.firebase_uid, request.requester_email, request.requester_name, request.requester_team,
                item.laptop_id, item.asset_category, item.asset_no,
                request.start_date::text AS start_date, request.due_date::text AS due_date, request.purpose, request.status,
                request.requested_at_text, request.returned_at, request.actual_return_date::text AS actual_return_date,
                request.overdue_days_at_return, request.source_created_at, request.source_updated_at,
                request.created_at, request.updated_at
           FROM app_rental_requests request
           LEFT JOIN app_rental_request_items item ON item.rental_request_id = request.id
          WHERE request.firebase_uid = ANY($1::text[])
          ORDER BY COALESCE(request.source_created_at, request.created_at) DESC, request.request_id DESC`,
        [uids],
      );
      return Object.freeze(result.rows.map(mapMemberRentalHistoryRow));
    },

    async approveRejoinedMemberAndConsolidate({ firebaseUid, appUserId, actorFirebaseUid }) {
      const targetUid = String(firebaseUid || '').trim();
      if (!targetUid || !appUserId) {
        const error = new Error('Rejoined member approval target is invalid.');
        error.code = 'rejoin_approval_target_invalid';
        error.status = 400;
        throw error;
      }
      return withTransaction(async (client) => {
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`member:${targetUid}`]);
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`member-rejoin-consolidation:${targetUid}`]);

        const targetResult = await client.query(
          `SELECT * FROM app_member_accounts WHERE firebase_uid=$1 FOR UPDATE`,
          [targetUid],
        );
        const targetRow = targetResult.rows[0];
        if (!targetRow) {
          const error = new Error('Rejoined member account was not found.');
          error.code = 'member_account_not_synchronized';
          error.status = 409;
          throw error;
        }
        if (String(targetRow.status || '').trim() !== 'pending' || targetRow.rejoined_account !== true) {
          const error = new Error('Only pending rejoined members can use consolidation approval.');
          error.code = 'rejoin_approval_state_invalid';
          error.status = 409;
          throw error;
        }
        if (String(targetRow.app_user_id || '') !== String(appUserId)) {
          const error = new Error('Rejoined member identity link does not match the approval target.');
          error.code = 'rejoin_approval_identity_mismatch';
          error.status = 409;
          throw error;
        }

        const previousUids = Array.from(new Set(
          (Array.isArray(targetRow.previous_account_uids) ? targetRow.previous_account_uids : [])
            .map((value) => String(value || '').trim())
            .filter((value) => value && value !== targetUid),
        ));
        const previousRowsResult = previousUids.length
          ? await client.query(
              `SELECT * FROM app_member_accounts WHERE firebase_uid=ANY($1::text[]) ORDER BY firebase_uid FOR UPDATE`,
              [previousUids],
            )
          : { rows: [] };
        const previousRows = previousRowsResult.rows || [];
        const invalidPrevious = previousRows.find((row) => String(row.status || '').trim() !== 'retired');
        if (invalidPrevious) {
          const error = new Error('A linked previous account is no longer retired.');
          error.code = 'rejoin_previous_account_state_invalid';
          error.status = 409;
          throw error;
        }

        const linkRowsResult = previousUids.length
          ? await client.query(
              `SELECT app_user_id, firebase_uid FROM app_user_firebase_links WHERE firebase_uid=ANY($1::text[]) FOR UPDATE`,
              [previousUids],
            )
          : { rows: [] };
        const previousAppUserIds = Array.from(new Set([
          ...previousRows.map((row) => row.app_user_id),
          ...(linkRowsResult.rows || []).map((row) => row.app_user_id),
        ].filter((value) => value != null).map(String)));

        const linkedIdentityCollision = previousAppUserIds.length
          ? await client.query(
              `SELECT firebase_uid, app_user_id
                 FROM app_member_accounts
                WHERE firebase_uid <> ALL($1::text[])
                  AND firebase_uid <> $2
                  AND app_user_id=ANY($3::bigint[])
                LIMIT 1`,
              [previousUids, targetUid, previousAppUserIds],
            )
          : { rowCount: 0 };
        if (linkedIdentityCollision.rowCount > 0) {
          const error = new Error('A previous Clerk/PostgreSQL identity is shared by another member account.');
          error.code = 'rejoin_previous_identity_shared';
          error.status = 409;
          throw error;
        }

        const blockingUids = [targetUid, ...previousUids];
        const blockerResult = await client.query(
          `SELECT COUNT(*)::bigint AS count
             FROM app_rental_requests
            WHERE firebase_uid=ANY($1::text[])
              AND status IN ('신청중','보류','대여중')`,
          [blockingUids],
        );
        if (Number(blockerResult.rows[0]?.count || 0) > 0) {
          const error = new Error('Previous account still has active rental requests.');
          error.code = 'rejoined_member_active_requests';
          error.status = 409;
          throw error;
        }

        const transferCounts = { rentalRequests: 0, rentalEventActors: 0, previousRestrictions: 0, previousTerms: 0, previousProfileEvents: 0, previousAccounts: 0, previousIdentities: 0 };
        if (previousUids.length) {
          const requests = await client.query(
            `UPDATE app_rental_requests
                SET app_user_id=$2, firebase_uid=$1,
                    requester_email=$3, requester_name=$4, requester_team=$5,
                    idempotency_key='rejoin-transfer:' || md5(firebase_uid || ':' || request_id || ':' || idempotency_key),
                    source_mode='postgresql-rejoin-consolidated', updated_at=NOW()
              WHERE firebase_uid=ANY($6::text[])
                 OR (${previousAppUserIds.length ? 'app_user_id=ANY($7::bigint[])' : 'FALSE'})`,
            previousAppUserIds.length
              ? [targetUid, appUserId, targetRow.email || '', targetRow.name || '', targetRow.team || '', previousUids, previousAppUserIds]
              : [targetUid, appUserId, targetRow.email || '', targetRow.name || '', targetRow.team || '', previousUids],
          );
          transferCounts.rentalRequests = requests.rowCount;

          const eventActors = await client.query(
            `UPDATE app_rental_request_events
                SET actor_app_user_id=$2, actor_firebase_uid=$1,
                    event_payload=CASE WHEN jsonb_typeof(event_payload)='object'
                      THEN jsonb_set(jsonb_set(event_payload,'{actorUid}',to_jsonb($1::text),true),'{actorName}',to_jsonb($3::text),true)
                      ELSE event_payload END
              WHERE actor_firebase_uid=ANY($4::text[])
                 OR (${previousAppUserIds.length ? 'actor_app_user_id=ANY($5::bigint[])' : 'FALSE'})`,
            previousAppUserIds.length
              ? [targetUid, appUserId, targetRow.name || '', previousUids, previousAppUserIds]
              : [targetUid, appUserId, targetRow.name || '', previousUids],
          );
          transferCounts.rentalEventActors = eventActors.rowCount;
        }

        const restrictionRows = await client.query(
          `SELECT firebase_uid, restriction_exists, restriction_payload, authoritative_updated_at, updated_at
             FROM app_rental_restrictions
            WHERE firebase_uid=$1 OR (${previousUids.length ? 'firebase_uid=ANY($2::text[])' : 'FALSE'})
            ORDER BY CASE WHEN firebase_uid=$1 THEN 0 ELSE 1 END, restriction_exists DESC, authoritative_updated_at DESC NULLS LAST, updated_at DESC`,
          previousUids.length ? [targetUid, previousUids] : [targetUid],
        );
        const targetRestriction = restrictionRows.rows.find((row) => row.firebase_uid === targetUid);
        const sourceRestriction = (targetRestriction?.restriction_exists ? targetRestriction : null)
          || restrictionRows.rows.find((row) => row.firebase_uid !== targetUid && row.restriction_exists)
          || targetRestriction
          || null;
        const normalizedRestriction = sourceRestriction?.restriction_exists
          ? { ...(sourceRestriction.restriction_payload || {}), uid: targetUid }
          : {};
        delete normalizedRestriction.inheritedFromPreviousAccount;
        delete normalizedRestriction.inheritedFromFirebaseUid;
        await client.query(
          `INSERT INTO app_rental_restrictions (
             firebase_uid, app_user_id, restriction_exists, restriction_payload, source_document_path,
             source_updated_at, source_hash, synced_at, authority_mode, mirror_state, last_mutation_id, authoritative_updated_at
           ) VALUES ($1,$2,$3,$4::jsonb,$5,NOW(),$6,NOW(),'postgresql-authoritative','retired','',NOW())
           ON CONFLICT (firebase_uid) DO UPDATE SET
             app_user_id=EXCLUDED.app_user_id, restriction_exists=EXCLUDED.restriction_exists,
             restriction_payload=EXCLUDED.restriction_payload, source_document_path=EXCLUDED.source_document_path,
             source_updated_at=NOW(), source_hash=EXCLUDED.source_hash, synced_at=NOW(),
             authority_mode='postgresql-authoritative', mirror_state='retired', authoritative_updated_at=NOW(), updated_at=NOW()`,
          [targetUid, appUserId, Boolean(sourceRestriction?.restriction_exists), JSON.stringify(normalizedRestriction), `postgresql/app_rental_restrictions/${targetUid}`, hashPayload(normalizedRestriction)],
        );
        if (previousUids.length) {
          const restrictions = await client.query(`DELETE FROM app_rental_restrictions WHERE firebase_uid=ANY($1::text[])`, [previousUids]);
          transferCounts.previousRestrictions = restrictions.rowCount;
          const termLogs = await client.query(`DELETE FROM app_user_term_consent_logs WHERE firebase_uid=ANY($1::text[])`, [previousUids]);
          const termStates = await client.query(`DELETE FROM app_user_term_consent_states WHERE firebase_uid=ANY($1::text[])`, [previousUids]);
          transferCounts.previousTerms = termLogs.rowCount + termStates.rowCount;
          const profileEvents = await client.query(
            `DELETE FROM app_member_profile_events
              WHERE firebase_uid=ANY($1::text[]) OR actor_firebase_uid=ANY($1::text[])
                 OR (${previousAppUserIds.length ? 'app_user_id=ANY($2::bigint[])' : 'FALSE'})`,
            previousAppUserIds.length ? [previousUids, previousAppUserIds] : [previousUids],
          );
          transferCounts.previousProfileEvents = profileEvents.rowCount;
        }

        const beforeProfile = memberProjection(mapMemberAccountRow(targetRow));
        const nextProfile = { ...beforeProfile, status: 'active', rejoinedAccount: false, previousAccountUids: [] };
        const mutationId = randomUUID();
        const sourceHash = hashPayload(nextProfile);
        await client.query(
          `UPDATE app_member_accounts
              SET status='active', rejoined_account=FALSE, previous_account_uids='[]'::jsonb,
                  source_hash=$2, authority_mode='postgresql-authoritative', mirror_state='retired',
                  last_mutation_id=$3, source_updated_at=NOW(), authoritative_updated_at=NOW(), synced_at=NOW(), updated_at=NOW()
            WHERE firebase_uid=$1`,
          [targetUid, sourceHash, mutationId],
        );

        if (previousUids.length) {
          await client.query(
            `UPDATE app_member_accounts current
                SET previous_account_uids=COALESCE((
                      SELECT jsonb_agg(value)
                        FROM jsonb_array_elements_text(current.previous_account_uids) AS value
                       WHERE NOT (value = ANY($1::text[]))
                    ), '[]'::jsonb),
                    rejoined_account=EXISTS(
                      SELECT 1 FROM jsonb_array_elements_text(current.previous_account_uids) AS value
                       WHERE NOT (value = ANY($1::text[]))
                    ),
                    updated_at=NOW(), authoritative_updated_at=NOW()
              WHERE current.firebase_uid <> $2
                AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(current.previous_account_uids) AS value WHERE value = ANY($1::text[]))`,
            [previousUids, targetUid],
          );
          if (previousAppUserIds.length) {
            const identityReferenceCheck = await client.query(
              `SELECT
                 (SELECT COUNT(*) FROM app_rental_requests WHERE app_user_id=ANY($1::bigint[]))::bigint AS requests,
                 (SELECT COUNT(*) FROM app_rental_request_events WHERE actor_app_user_id=ANY($1::bigint[]))::bigint AS rental_event_actor_refs,
                 (SELECT COUNT(*) FROM app_rental_restrictions WHERE app_user_id=ANY($1::bigint[]))::bigint AS restrictions,
                 (SELECT COUNT(*) FROM app_member_profile_events WHERE app_user_id=ANY($1::bigint[]))::bigint AS profile_events,
                 (SELECT COUNT(*) FROM app_member_accounts WHERE firebase_uid <> ALL($2::text[]) AND firebase_uid <> $3 AND app_user_id=ANY($1::bigint[]))::bigint AS member_refs`,
              [previousAppUserIds, previousUids, targetUid],
            );
            const identityRefs = identityReferenceCheck.rows[0] || {};
            if (Object.values(identityRefs).some((value) => Number(value || 0) > 0)) {
              const error = new Error('Previous identity still owns business records after rejoin transfer.');
              error.code = 'rejoin_consolidation_identity_reference';
              error.status = 500;
              throw error;
            }
          }
          const oldMembers = await client.query(`DELETE FROM app_member_accounts WHERE firebase_uid=ANY($1::text[])`, [previousUids]);
          transferCounts.previousAccounts = oldMembers.rowCount;
          await client.query(`DELETE FROM app_user_firebase_links WHERE firebase_uid=ANY($1::text[])`, [previousUids]);
          if (previousAppUserIds.length) {
            const identities = await client.query(`DELETE FROM app_user_identities WHERE id=ANY($1::bigint[])`, [previousAppUserIds]);
            transferCounts.previousIdentities = identities.rowCount;
          }
        }

        const auditBeforeProfile = { ...beforeProfile, previousAccountUids: [] };
        await client.query(
          `INSERT INTO app_member_profile_events (id, app_user_id, firebase_uid, actor_firebase_uid, actor_type, action, before_payload, after_payload, firestore_mirror_state, completed_at)
           VALUES ($1::uuid,$2,$3,$4,'admin','rejoin-approved-consolidated',$5::jsonb,$6::jsonb,'retired',NOW())`,
          [mutationId, appUserId, targetUid, actorFirebaseUid || '', JSON.stringify(auditBeforeProfile), JSON.stringify(nextProfile)],
        );

        if (previousUids.length) {
          const orphanResult = await client.query(
            `SELECT
               (SELECT COUNT(*) FROM app_member_accounts WHERE firebase_uid=ANY($1::text[]))::bigint AS members,
               (SELECT COUNT(*) FROM app_user_firebase_links WHERE firebase_uid=ANY($1::text[]))::bigint AS links,
               (SELECT COUNT(*) FROM app_rental_requests WHERE firebase_uid=ANY($1::text[]))::bigint AS requests,
               (SELECT COUNT(*) FROM app_rental_request_events WHERE actor_firebase_uid=ANY($1::text[]))::bigint AS rental_event_actor_refs,
               (SELECT COUNT(*) FROM app_rental_restrictions WHERE firebase_uid=ANY($1::text[]))::bigint AS restrictions,
               (SELECT COUNT(*) FROM app_user_term_consent_states WHERE firebase_uid=ANY($1::text[]))::bigint AS term_states,
               (SELECT COUNT(*) FROM app_user_term_consent_logs WHERE firebase_uid=ANY($1::text[]))::bigint AS term_logs,
               (SELECT COUNT(*) FROM app_member_profile_events WHERE firebase_uid=ANY($1::text[]) OR actor_firebase_uid=ANY($1::text[]))::bigint AS profile_events,
               (SELECT COUNT(*) FROM app_member_accounts current WHERE EXISTS (SELECT 1 FROM jsonb_array_elements_text(current.previous_account_uids) AS value WHERE value = ANY($1::text[])))::bigint AS lineage_refs,
               (SELECT COUNT(*) FROM app_rental_request_events event WHERE EXISTS (SELECT 1 FROM unnest($1::text[]) uid WHERE event.event_payload::text LIKE '%' || uid || '%'))::bigint AS rental_event_payload_refs,
               (SELECT COUNT(*) FROM app_rental_requests request WHERE EXISTS (SELECT 1 FROM unnest($1::text[]) uid WHERE COALESCE(request.user_action_request::text,'') LIKE '%' || uid || '%' OR COALESCE(request.extension_history::text,'') LIKE '%' || uid || '%'))::bigint AS rental_request_payload_refs,
               (SELECT COUNT(*) FROM app_rental_restrictions restriction WHERE EXISTS (SELECT 1 FROM unnest($1::text[]) uid WHERE restriction.restriction_payload::text LIKE '%' || uid || '%'))::bigint AS restriction_payload_refs,
               (SELECT COUNT(*) FROM app_member_profile_events event WHERE EXISTS (SELECT 1 FROM unnest($1::text[]) uid WHERE event.before_payload::text LIKE '%' || uid || '%' OR event.after_payload::text LIKE '%' || uid || '%'))::bigint AS profile_payload_refs`,
            [previousUids],
          );
          const orphan = orphanResult.rows[0] || {};
          if (Object.values(orphan).some((value) => Number(value || 0) > 0)) {
            const error = new Error('Rejoined member approval left previous-account references.');
            error.code = 'rejoin_consolidation_orphan_reference';
            error.status = 500;
            throw error;
          }
          if (previousAppUserIds.length) {
            const identityOrphans = await client.query(`SELECT COUNT(*)::bigint AS count FROM app_user_identities WHERE id=ANY($1::bigint[])`, [previousAppUserIds]);
            if (Number(identityOrphans.rows[0]?.count || 0) > 0) {
              const error = new Error('Rejoined member approval left previous identity rows.');
              error.code = 'rejoin_consolidation_identity_orphan';
              error.status = 500;
              throw error;
            }
          }
        }

        await enqueueUserMail({ client,eventKey:'signup_approved',eventId:`member-approved:${mutationId}`,
          recipientEmail:targetRow.email,values:memberMailValues('signup_approved',targetRow,{
            _memberId:targetRow.firebase_uid, signupReviewedAt:new Date().toISOString()})});
        return Object.freeze({ mutationId, sourceHash, profile: Object.freeze(nextProfile), transferCounts: Object.freeze(transferCounts), previousAccountUids: Object.freeze(previousUids) });
      });
    },

    async mutateProfile({ appUserId, firebaseUid, actorFirebaseUid, actorType, action, beforeProfile, nextProfile, beforeMirror = null, mirrorState = 'synced' }) {
      return withTransaction(async (client) => {
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`member:${firebaseUid}`]);
        const mutationId = randomUUID();
        const sourceHash = hashPayload(memberProjection(nextProfile));
        await client.query(
          `INSERT INTO app_member_profile_events (
             id, app_user_id, firebase_uid, actor_firebase_uid, actor_type, action,
             before_payload, after_payload, firestore_mirror_state
           ) VALUES ($1::uuid, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, 'pending')`,
          [mutationId, appUserId, firebaseUid, actorFirebaseUid || '', actorType || 'user', action, JSON.stringify(beforeProfile || {}), JSON.stringify(nextProfile || {})],
        );
        const updated = await client.query(
          `INSERT INTO app_member_accounts (
             firebase_uid, app_user_id, email, masked_email, name, team, phone, status,
             directory_member_id, directory_verified_version, directory_override_by_admin, profile_required_reason,
             rejoined_account, terms_consent_revision, terms_consent_policy_version,
             identity_key, recovery_key, previous_account_uids, source_hash,
             authority_mode, mirror_state, last_mutation_id, source_updated_at,
             authoritative_updated_at, synced_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18::jsonb,$19,
                     'postgresql-authoritative','pending',$20,NOW(),NOW(),NOW())
           ON CONFLICT (firebase_uid) DO UPDATE SET
             app_user_id=COALESCE(EXCLUDED.app_user_id,app_member_accounts.app_user_id),
             email=EXCLUDED.email, masked_email=EXCLUDED.masked_email, name=EXCLUDED.name,
             team=EXCLUDED.team, phone=EXCLUDED.phone, status=EXCLUDED.status,
             directory_member_id=EXCLUDED.directory_member_id,
             directory_verified_version=EXCLUDED.directory_verified_version,
             directory_override_by_admin=EXCLUDED.directory_override_by_admin,
             profile_required_reason=EXCLUDED.profile_required_reason,
             rejoined_account=EXCLUDED.rejoined_account,
             terms_consent_revision=EXCLUDED.terms_consent_revision,
             terms_consent_policy_version=EXCLUDED.terms_consent_policy_version,
             identity_key=EXCLUDED.identity_key, recovery_key=EXCLUDED.recovery_key,
             previous_account_uids=EXCLUDED.previous_account_uids, source_hash=EXCLUDED.source_hash,
             authority_mode='postgresql-authoritative', mirror_state='pending',
             last_mutation_id=EXCLUDED.last_mutation_id, source_updated_at=NOW(),
             authoritative_updated_at=NOW(), synced_at=NOW(), updated_at=NOW()
           RETURNING *`,
          [firebaseUid, appUserId, nextProfile.email || '', nextProfile.maskedEmail || '', nextProfile.name || '', nextProfile.team || '', nextProfile.phone || '', nextProfile.status || '', nextProfile.directoryMemberId || '', Number(nextProfile.directoryVerifiedVersion || 0), Boolean(nextProfile.directoryOverrideByAdmin), nextProfile.profileRequiredReason || '', Boolean(nextProfile.rejoinedAccount), Number(nextProfile.termsConsentRevision || 0), Number(nextProfile.termsConsentPolicyVersion || 0), nextProfile.identityKey || '', nextProfile.recoveryKey || '', JSON.stringify(nextProfile.previousAccountUids || []), sourceHash, mutationId],
        );
        if (typeof beforeMirror === 'function') await beforeMirror({ client, mutationId, canonical: updated.rows[0] });
        const finalMirrorState = mirrorState === 'retired' ? 'retired' : 'synced';
        await client.query(`UPDATE app_member_accounts SET mirror_state=$3, synced_at=NOW(), updated_at=NOW() WHERE firebase_uid=$1 AND last_mutation_id=$2`, [firebaseUid, mutationId, finalMirrorState]);
        await client.query(
          `UPDATE app_member_profile_events SET firestore_mirror_state=$2, completed_at=NOW() WHERE id=$1::uuid`,
          [mutationId, finalMirrorState],
        );
        return { mutationId, sourceHash };
      });
    },

    async mutateStatus({ appUserId, firebaseUid, actorFirebaseUid, nextStatus, beforeProfile, nextProfile, nextRestriction = null, beforeMirror = null, mirrorState = 'synced' }) {
      return withTransaction(async (client) => {
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`member:${firebaseUid}`]);
        const mutationId = randomUUID();
        const sourceHash = hashPayload(memberProjection(nextProfile));
        await client.query(
          `INSERT INTO app_member_profile_events (id, app_user_id, firebase_uid, actor_firebase_uid, actor_type, action, before_payload, after_payload, firestore_mirror_state)
           VALUES ($1::uuid,$2,$3,$4,'admin','status-change',$5::jsonb,$6::jsonb,'pending')`,
          [mutationId, appUserId, firebaseUid, actorFirebaseUid || '', JSON.stringify(beforeProfile || {}), JSON.stringify(nextProfile || {})],
        );
        await client.query(
          `INSERT INTO app_member_accounts (firebase_uid,app_user_id,email,masked_email,name,team,phone,status,directory_member_id,directory_verified_version,profile_required_reason,rejoined_account,terms_consent_revision,terms_consent_policy_version,identity_key,recovery_key,previous_account_uids,source_hash,authority_mode,mirror_state,last_mutation_id,source_updated_at,authoritative_updated_at,synced_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb,$18,'postgresql-authoritative','pending',$19,NOW(),NOW(),NOW())
           ON CONFLICT (firebase_uid) DO UPDATE SET status=EXCLUDED.status, app_user_id=COALESCE(EXCLUDED.app_user_id,app_member_accounts.app_user_id), source_hash=EXCLUDED.source_hash, authority_mode='postgresql-authoritative', mirror_state='pending', last_mutation_id=EXCLUDED.last_mutation_id, source_updated_at=NOW(), authoritative_updated_at=NOW(), synced_at=NOW(), updated_at=NOW()`,
          [firebaseUid, appUserId, nextProfile.email || '', nextProfile.maskedEmail || '', nextProfile.name || '', nextProfile.team || '', nextProfile.phone || '', nextStatus, nextProfile.directoryMemberId || '', Number(nextProfile.directoryVerifiedVersion || 0), nextProfile.profileRequiredReason || '', Boolean(nextProfile.rejoinedAccount), Number(nextProfile.termsConsentRevision || 0), Number(nextProfile.termsConsentPolicyVersion || 0), nextProfile.identityKey || '', nextProfile.recoveryKey || '', JSON.stringify(nextProfile.previousAccountUids || []), sourceHash, mutationId],
        );
        if (nextRestriction) {
          await client.query(
            `INSERT INTO app_rental_restrictions (
               firebase_uid, app_user_id, restriction_exists, restriction_payload, source_document_path,
               source_updated_at, source_hash, synced_at, authority_mode, mirror_state, last_mutation_id, authoritative_updated_at
             ) VALUES ($1,$2,true,$3::jsonb,$4,NOW(),$5,NOW(),'postgresql-authoritative','pending',$6,NOW())
             ON CONFLICT (firebase_uid) DO UPDATE SET
               app_user_id=COALESCE(EXCLUDED.app_user_id,app_rental_restrictions.app_user_id),
               restriction_exists=true, restriction_payload=EXCLUDED.restriction_payload,
               source_document_path=EXCLUDED.source_document_path, source_updated_at=NOW(), source_hash=EXCLUDED.source_hash,
               synced_at=NOW(), authority_mode='postgresql-authoritative', mirror_state='pending',
               last_mutation_id=EXCLUDED.last_mutation_id, authoritative_updated_at=NOW(), updated_at=NOW()`,
            [firebaseUid, appUserId, JSON.stringify(nextRestriction), `postgresql/app_rental_restrictions/${firebaseUid}`, hashPayload(nextRestriction), mutationId],
          );
        }
        if (typeof beforeMirror === 'function') await beforeMirror({ client, mutationId });
        const finalMirrorState = mirrorState === 'retired' ? 'retired' : 'synced';
        await client.query(`UPDATE app_member_accounts SET mirror_state=$3, synced_at=NOW(), updated_at=NOW() WHERE firebase_uid=$1 AND last_mutation_id=$2`, [firebaseUid, mutationId, finalMirrorState]);
        if (nextRestriction) {
          await client.query(
            `UPDATE app_rental_restrictions SET mirror_state=$3, synced_at=NOW(), updated_at=NOW() WHERE firebase_uid=$1 AND last_mutation_id=$2`,
            [firebaseUid, mutationId, finalMirrorState],
          );
        }
        await client.query(`UPDATE app_member_profile_events SET firestore_mirror_state=$2, completed_at=NOW() WHERE id=$1::uuid`, [mutationId, finalMirrorState]);
        const oldStatus=String(beforeProfile?.status||'');
        const mailKey=oldStatus==='pending' && nextStatus==='active' ? 'signup_approved' :
          oldStatus==='blocked' && nextStatus==='active' ? 'account_unrestricted' :
          ['active','profileRequired'].includes(oldStatus) && nextStatus==='blocked' ? 'account_restricted' : null;
        if(mailKey) await enqueueUserMail({client,eventKey:mailKey,eventId:`member-status:${mutationId}`,
          recipientEmail:nextProfile?.email || beforeProfile?.email,
          values:memberMailValues(mailKey,nextProfile,{
            _memberId:firebaseUid, signupReviewedAt:new Date().toISOString(), restrictedAt: mailKey==='account_restricted'?new Date().toISOString():'',
            unrestrictedAt:mailKey==='account_unrestricted'?new Date().toISOString():''})});
        return { mutationId, sourceHash };
      });
    },

    async upsertRestrictionAuthoritative({ firebaseUid, appUserId = null, restriction, mutationId = '', mirrorState = 'synced' }) {
      const payload = restriction || {};
      const result = await pool.query(
        `INSERT INTO app_rental_restrictions (
           firebase_uid, app_user_id, restriction_exists, restriction_payload, source_document_path,
           source_updated_at, source_hash, synced_at, authority_mode, mirror_state, last_mutation_id, authoritative_updated_at
         ) VALUES ($1,$2,true,$3::jsonb,$4,NOW(),$5,NOW(),'postgresql-authoritative',$7,$6,NOW())
         ON CONFLICT (firebase_uid) DO UPDATE SET
           app_user_id=COALESCE(EXCLUDED.app_user_id,app_rental_restrictions.app_user_id),
           restriction_exists=true, restriction_payload=EXCLUDED.restriction_payload,
           source_document_path=EXCLUDED.source_document_path, source_updated_at=NOW(), source_hash=EXCLUDED.source_hash,
           synced_at=NOW(), authority_mode='postgresql-authoritative', mirror_state=EXCLUDED.mirror_state,
           last_mutation_id=EXCLUDED.last_mutation_id, authoritative_updated_at=NOW(), updated_at=NOW()
         RETURNING firebase_uid, app_user_id, restriction_payload, authority_mode, mirror_state, synced_at`,
        [firebaseUid, appUserId, JSON.stringify(payload), `postgresql/app_rental_restrictions/${firebaseUid}`, hashPayload(payload), mutationId || randomUUID(), mirrorState],
      );
      return result.rows[0];
    },

    async syncAdminRegistry(admins = []) {
      return withTransaction(async (client) => {
        for (const admin of admins) {
          await client.query(
            `INSERT INTO app_admin_identity_registry (
               firebase_uid, admin_login_id, auth_email, organization_name, user_name, phone, admin_role,
               status, clerk_link_state, source_hash, source_updated_at, synced_at
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,'active','unlinked',$8,$9,NOW())
             ON CONFLICT (firebase_uid) DO UPDATE SET
               admin_login_id=EXCLUDED.admin_login_id, auth_email=EXCLUDED.auth_email,
               organization_name=EXCLUDED.organization_name, user_name=EXCLUDED.user_name, phone=EXCLUDED.phone,
               admin_role=EXCLUDED.admin_role, status='active', source_hash=EXCLUDED.source_hash,
               source_updated_at=EXCLUDED.source_updated_at, synced_at=NOW(), updated_at=NOW()`,
            [admin.firebaseUid, admin.adminLoginId, admin.authEmail, admin.organizationName, admin.userName, admin.phone, admin.adminRole, hashPayload(admin), admin.sourceUpdatedAt || null],
          );
        }
        const keep = admins.map((item) => item.firebaseUid).filter(Boolean);
        if (keep.length) {
          await client.query(`UPDATE app_admin_identity_registry SET status='retired', updated_at=NOW() WHERE NOT (firebase_uid = ANY($1::text[])) AND status <> 'retired'`, [keep]);
        }
        const result = await client.query(`SELECT firebase_uid, admin_login_id, auth_email, organization_name, user_name, phone, admin_role, status, clerk_user_id, clerk_link_state, synced_at, updated_at FROM app_admin_identity_registry ORDER BY lower(admin_login_id), firebase_uid`);
        return result.rows;
      });
    },
  });
};
