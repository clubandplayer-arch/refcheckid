import { createHash, randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { preparedApp, dataset } from './runtime-fixtures.js';
import { createRestApiRouter } from '../src/api/router.js';
import type { AuthContext } from '../src/api/http.js';
import type { PhotoApproval } from '../src/domain/index.js';
it('preflights annual reasons, uses bounded own-club metadata and creates one pending approval across retries and competing uploads', async () => {
  const app = await preparedApp(),
    router = createRestApiRouter(app),
    person = dataset.photoPlan.find(
      (p) => p.subjectKind === 'athlete' && p.manager === 'homeManager',
    )!,
    federationId = dataset.federationSyncPayload.federations[0].id,
    clubId = dataset.federationSyncPayload.clubs[0].id;
  const manager: AuthContext = { actorId: randomUUID(), roles: ['manager'], clubIds: [clubId] },
    federation: AuthContext = {
      actorId: randomUUID(),
      roles: ['federation'],
      federationIds: [federationId],
    };
  const call = (path: string, body?: unknown, auth = manager) => {
    const url = new URL(path, 'https://test.invalid');
    return router.handle({
      method: body ? 'POST' : 'GET',
      path: url.pathname,
      headers: {},
      query: Object.fromEntries(url.searchParams),
      ...(body ? { body } : {}),
      auth,
    });
  };
  const bytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
    'base64',
  );
  const upload = {
    subjectKind: person.subjectKind,
    subjectId: person.subjectId,
    registrationId: person.registrationId,
    federationId,
    seasonId: dataset.seasonId,
    mimeType: 'image/png',
    fileSizeBytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
  const policy = () =>
    call(`/api/v1/platform/club-photo-roster/${clubId}?registrations=${person.registrationId}`);
  try {
    expect((await policy()).body).toMatchObject({
      items: [{ status: 'missing', requiresReplacementReason: false }],
    });
    const first = await call('/api/v1/photos/upload-intent', upload),
      parallel = await call('/api/v1/photos/upload-intent', upload);
    expect(first.status).toBe(202);
    expect(parallel.status).toBe(202);
    type Intent = { intent: { uploadId: string; objectKey: string } };
    const a = (first.body as Intent).intent,
      b = (parallel.body as Intent).intent;
    const complete = await call(`/api/v1/photos/uploads/${a.uploadId}/complete`, {
      objectKey: a.objectKey,
      contentBase64: bytes.toString('base64'),
    });
    expect(complete.status).toBe(200);
    expect(
      (
        await call(`/api/v1/photos/uploads/${a.uploadId}/complete`, {
          objectKey: a.objectKey,
          contentBase64: bytes.toString('base64'),
        })
      ).body,
    ).toEqual(complete.body);
    expect(
      (
        await call(`/api/v1/photos/uploads/${b.uploadId}/complete`, {
          objectKey: b.objectKey,
          contentBase64: bytes.toString('base64'),
        })
      ).status,
    ).toBe(409);
    expect((await call('/api/v1/photos/upload-intent', upload)).status).toBe(409);
    let approvals = await app.repositories.photoApprovals.listPendingForRegistration(
      person.registrationId,
      dataset.seasonId,
    );
    expect(approvals).toHaveLength(1);
    expect((await policy()).body).toMatchObject({
      items: [{ status: 'pending', approvalId: approvals[0].id }],
    });
    await call(
      `/api/v1/photo-approvals/${approvals[0].id}/approve`,
      { reasonCode: 'identity_verified' },
      federation,
    );
    const replacement = (await call('/api/v1/photos/upload-intent', upload)).body as Intent;
    await call(`/api/v1/photos/uploads/${replacement.intent.uploadId}/complete`, {
      objectKey: replacement.intent.objectKey,
      contentBase64: bytes.toString('base64'),
    });
    approvals = await app.repositories.photoApprovals.listPendingForRegistration(
      person.registrationId,
      dataset.seasonId,
    );
    await call(
      `/api/v1/photo-approvals/${approvals[0].id}/approve`,
      { reasonCode: 'identity_verified' },
      federation,
    );
    expect((await policy()).body).toMatchObject({
      items: [{ status: 'active', requiresReplacementReason: true }],
    });
    expect(
      ((await policy()).body as { items: { currentPhotoUrl: string }[] }).items[0].currentPhotoUrl,
    ).toContain('rendition=thumb_320');
    const before = (await app.repositories.photoVersions.list()).length;
    expect((await call('/api/v1/photos/upload-intent', upload)).status).toBe(409);
    expect((await app.repositories.photoVersions.list()).length).toBe(before);
    expect(
      await app.repositories.photoApprovals.listPendingForRegistration(
        person.registrationId,
        dataset.seasonId,
      ),
    ).toHaveLength(0);
    const foreign = dataset.photoPlan.find((p) => p.manager === 'awayManager')!;
    expect(
      (
        await call(
          `/api/v1/platform/club-photo-roster/${clubId}?registrations=${foreign.registrationId}`,
        )
      ).status,
    ).toBe(403);
  } finally {
    await app.store.close();
  }
});

it('returns only the latest public federation decision for each authorized player or staff registration', async () => {
  const app = await preparedApp();
  const router = createRestApiRouter(app);
  const athlete = dataset.photoPlan.find((p) => p.subjectKind === 'athlete' && p.manager === 'homeManager')!;
  const staff = dataset.photoPlan.find((p) => p.subjectKind === 'staff_member' && p.manager === 'homeManager')!;
  const foreign = dataset.photoPlan.find((p) => p.manager === 'awayManager')!;
  const [club, otherClub] = dataset.federationSyncPayload.clubs;
  const decidedAt = '2026-08-01T10:00:00Z';
  const newer = '2026-08-02T10:00:00Z';
  const internalNotes = 'Internal review details';
  const manager: AuthContext = { actorId: randomUUID(), roles: ['manager'], clubIds: [club.id] };
  const roster = (ids: string[], clubId = club.id, auth = manager) => router.handle({
    method: 'GET',
    path: `/api/v1/platform/club-photo-roster/${clubId}`,
    headers: {},
    query: { registrations: ids.join(',') },
    auth,
  });
  const approval = (overrides: Partial<PhotoApproval> = {}): PhotoApproval => ({
    id: randomUUID(),
    photoVersionId: randomUUID(),
    federationId: club.federationId,
    disciplineId: null,
    seasonId: dataset.seasonId,
    registrationId: athlete.registrationId,
    requestedByUserId: manager.actorId,
    requestedAt: '2026-07-31T10:00:00Z',
    decidedByUserId: randomUUID(),
    decidedAt,
    status: 'rejected',
    decisionReasonCode: 'quality_issue',
    decisionNotes: internalNotes,
    scope: 'single_registration',
    slaDueAt: null,
    createdAt: decidedAt,
    updatedAt: decidedAt,
    deletedAt: null,
    ...overrides,
  });

  try {
    expect((await roster([athlete.registrationId])).body).toMatchObject({
      items: [{ lastFederationDecision: null }],
    });

    const pending = approval({ status: 'pending', requestedAt: newer, decidedAt: null, decisionReasonCode: null });
    const rows = [
      approval({ decidedAt: '2026-07-31T11:00:00Z', decisionReasonCode: 'face_not_visible' }),
      approval(),
      pending,
      approval({ status: 'cancelled', decidedAt: newer, decisionReasonCode: 'duplicate_request' }),
      approval({ decidedAt: newer, decisionReasonCode: 'duplicate_request' }),
      approval({ decidedAt: newer, seasonId: 'other-season' }),
      approval({ decidedAt: newer, federationId: randomUUID() }),
      approval({ decidedAt: newer, deletedAt: newer }),
      approval({ decidedAt: null }),
      approval({ registrationId: staff.registrationId, status: 'approved', decisionReasonCode: 'approved' }),
      approval({ registrationId: foreign.registrationId, decidedAt: newer, decisionReasonCode: 'document_mismatch' }),
    ];
    for (const row of rows) await app.store.put('photo_approvals', row);

    const response = await roster([athlete.registrationId, staff.registrationId]);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      items: [
        { registrationId: athlete.registrationId, status: 'pending', approvalId: pending.id },
        { registrationId: staff.registrationId },
      ],
    });
    const { items } = response.body as { items: { lastFederationDecision: unknown }[] };
    expect(items.map((item) => item.lastFederationDecision)).toEqual([
      { status: 'rejected', decidedAt, reasonCode: 'quality_issue', reasonText: 'Qualità immagine insufficiente' },
      { status: 'approved', decidedAt, reasonCode: null, reasonText: null },
    ]);
    expect(JSON.stringify(response.body)).not.toContain(internalNotes);

    await app.store.put('photo_approvals', approval({ decidedAt: newer, decisionReasonCode: 'private_reason' }));
    expect((await roster([athlete.registrationId])).body).toMatchObject({
      items: [{ lastFederationDecision: { status: 'rejected', decidedAt: newer, reasonCode: null, reasonText: null } }],
    });

    for (const denied of [
      await roster([athlete.registrationId, foreign.registrationId]),
      await roster([foreign.registrationId], otherClub.id),
      await roster([athlete.registrationId], club.id, { ...manager, roles: ['referee'] }),
    ]) {
      expect(denied.status).toBe(403);
      expect(denied.body).not.toHaveProperty('items');
      expect(JSON.stringify(denied.body)).not.toContain('document_mismatch');
    }
  } finally {
    await app.store.close();
  }
});
