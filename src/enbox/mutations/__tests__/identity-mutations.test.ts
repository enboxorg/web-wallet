import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';

import {
  createIdentity,
  importIdentity,
  updateDwnEndpoints,
  updateIdentityProfile,
} from '../identity-mutations';
import { reconcileIdentitySync } from '../../identity-sync';

const mocks = vi.hoisted(() => {
  const calls: string[] = [];
  const close = vi.fn();
  const connectModule = Symbol('ConnectModule');

  const profileRecord = { contextId: 'profile-context' };
  const walletRecord = {};
  const profileRepo = {
    profile: {
      set: vi.fn(async () => {
        calls.push('profile:set');
        return profileRecord;
      }),
      avatar: {
        set: vi.fn(async () => ({})),
        get: vi.fn(async () => undefined),
      },
      hero: {
        set: vi.fn(async () => ({})),
        get: vi.fn(async () => undefined),
      },
    },
  };
  // Map the typed records surface onto one spy per module path so tests can
  // assert the root and nested singleton operations independently.
  const nodeFor = (path: string): any =>
    path === 'profile' ? profileRepo.profile
      : path === 'profile/avatar' ? profileRepo.profile.avatar
        : path === 'profile/hero' ? profileRepo.profile.hero
          : undefined;

  const profileApi = {
    records: {
      query: vi.fn(async (path: string, request?: any) => {
        if (path === 'profile') {
          return { records: [] };
        }
        const record = await nodeFor(path)?.get(request?.within);
        return { records: record ? [record] : [] };
      }),
      set: vi.fn(async (path: string, request: any) => {
        if (path === 'profile') {
          return nodeFor(path).set(request);
        }
        return nodeFor(path).set(request.within, request);
      }),
    },
  };

  const connectApi = {
    records: {
      query: vi.fn(async () => ({ records: [] })),
      create: vi.fn(async () => {
        calls.push('wallet:create');
        return walletRecord;
      }),
    },
  };

  return {
    calls,
    close,
    connectModule,
    connectApi,
    profileRepo,
    profileApi,
    profileRecord,
    walletRecord,
    Enbox: vi.fn().mockImplementation(function Enbox() {
      return {
        close,
        using: vi.fn((module) => module === connectModule ? connectApi : profileApi),
      };
    }),
    ensureRegistration: vi.fn(),
    installModules: vi.fn(),
    validatePortableOwnerIdentity: vi.fn(),
  };
});

vi.mock('@enbox/browser', () => ({
  Enbox: mocks.Enbox,
}));

vi.mock('@enbox/modules', () => ({
  ProfileModule: Symbol('ProfileModule'),
  ConnectModule: mocks.connectModule,
  ProfileDefinition: { module: 'https://identity.foundation/modules/profile' },
  ConnectDefinition: { module: 'https://identity.foundation/modules/connect' },
}));

vi.mock('../../modules', async () => {
  const effect = await vi.importActual<typeof import('effect')>('effect');

  mocks.installModules.mockImplementation(() =>
    effect.Effect.sync(() => {
      mocks.calls.push('modules:install');
    })
  );

  return {
    IDENTITY_SYNC_MODULES : [
      'https://identity.foundation/modules/profile',
      'https://identity.foundation/modules/connect',
    ],
    installModulesEffect : mocks.installModules,
  };
});

vi.mock('../../registration', async () => {
  const effect = await vi.importActual<typeof import('effect')>('effect');

  mocks.ensureRegistration.mockImplementation(() =>
    effect.Effect.sync(() => {
      mocks.calls.push('registration:ensure');
    })
  );

  return {
    ensureRegistrationEffect: mocks.ensureRegistration,
  };
});

vi.mock('@/lib/dwn-endpoints', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/dwn-endpoints')>(),
  WALLET_URL: 'https://wallet.example',
}));

vi.mock('@/features/connect/portable-owner-identity', () => ({
  validatePortableOwnerIdentity: mocks.validatePortableOwnerIdentity,
}));

function createAgent(did = 'did:dht:new', didMetadata?: Record<string, unknown>) {
  return {
    agentDid: { uri: 'did:dht:agent' },
    identity: {
      create: vi.fn(async () => {
        mocks.calls.push('identity:create');
        return { did: { uri: did, metadata: didMetadata } };
      }),
      get: vi.fn(async () => undefined),
      import: vi.fn(async () => {
        mocks.calls.push('identity:import');
        return { did: { uri: did, metadata: didMetadata } };
      }),
      setMetadataName: vi.fn(async () => { mocks.calls.push('identity:setMetadataName'); }),
      setDwnEndpoints: vi.fn(async () => { mocks.calls.push('identity:setDwnEndpoints'); }),
      delete: vi.fn(async () => { mocks.calls.push('identity:delete'); }),
    },
    did: {
      delete: vi.fn(async () => { mocks.calls.push('did:delete'); }),
    },
    dwn: {
      getRemoteDwnEndpointUrls: vi.fn(async () => ['https://imported.example/dwn']),
    },
    sync: {
      ensureIdentityOptions: vi.fn(async () => {
        mocks.calls.push('sync:ensure-options');
        return true;
      }),
      sync: vi.fn(async (direction: string, options?: { did?: string }) => {
        mocks.calls.push(`sync:${direction}:${options?.did ?? 'all'}`);
      }),
      removeIdentity: vi.fn(async () => { mocks.calls.push('sync:remove'); }),
    },
  };
}

describe('identity mutations', () => {
  beforeEach(() => {
    mocks.calls.length = 0;
    vi.clearAllMocks();
    mocks.validatePortableOwnerIdentity.mockImplementation(async (portableIdentity: any) => ({
      did: portableIdentity.portableDid.uri,
      portableIdentity,
    }));
  });

  it('installs modules locally before live sync and profile writes', async () => {
    const did = 'did:dht:new';
    const dwnEndpoints = ['https://aws.example/dwn', 'https://fly.example/dwn'];
    const agent = createAgent(did);

    await createIdentity(agent, {
      persona: 'Personal',
      displayName: 'Alice',
      dwnEndpoints,
    });

    expect(mocks.installModules).toHaveBeenCalledWith(did);
    expect(mocks.ensureRegistration).toHaveBeenCalledWith(dwnEndpoints, [did]);
    expect(agent.sync.ensureIdentityOptions).toHaveBeenCalledWith({
      did,
      options: {
        modules: [
          'https://identity.foundation/modules/profile',
          'https://identity.foundation/modules/connect',
        ],
      },
    });
    expect(mocks.calls).toEqual([
      'identity:create',
      'registration:ensure',
      'modules:install',
      'sync:ensure-options',
      'profile:set',
      'wallet:create',
      `sync:push:${did}`,
    ]);
    expect(agent.sync.sync).toHaveBeenCalledWith('push', { did });
    expect(mocks.close).toHaveBeenCalledTimes(2);
  });

  it('still completes identity creation when immediate sync push fails', async () => {
    const did = 'did:dht:push-failed';
    const agent = createAgent(did);
    agent.sync.sync.mockRejectedValueOnce(new Error('remote busy'));

    await expect(createIdentity(agent, {
      persona      : 'Personal',
      displayName  : 'Alice',
      dwnEndpoints : ['https://fly.example/dwn'],
    })).resolves.toMatchObject({ did: { uri: did } });

    expect(agent.sync.sync).toHaveBeenCalledWith('push', { did });
  });

  it('delegates repeated sync setup to the SDK atomic reconciliation primitive', async () => {
    const did = 'did:dht:new';
    const agent = createAgent(did);
    agent.sync.ensureIdentityOptions
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);

    await createIdentity(agent, {
      persona: 'Personal',
      displayName: 'Alice',
      dwnEndpoints: ['https://fly.example/dwn'],
    });
    const result = await reconcileIdentitySync(agent, [{ did: { uri: did } }]);

    expect(agent.sync.ensureIdentityOptions).toHaveBeenCalledTimes(2);
    expect(result.changedDids).toEqual([]);
  });

  it('continues identity setup when initial sync registration is deferred', async () => {
    const agent = createAgent();
    agent.sync.ensureIdentityOptions.mockRejectedValueOnce(new Error('sync unavailable'));

    await expect(createIdentity(agent, {
      persona      : 'Personal',
      displayName  : 'Alice',
      dwnEndpoints : ['https://fly.example/dwn'],
    })).resolves.toMatchObject({ did: { uri: 'did:dht:new' } });

    expect(mocks.profileRepo.profile.set).toHaveBeenCalledOnce();
    expect(mocks.connectApi.records.create).toHaveBeenCalledOnce();
  });

  it('aborts and cleans up the local identity if the DHT publish failed', async () => {
    const did = 'did:dht:unpublished';
    const agent = createAgent(did, { published: false });

    await expect(createIdentity(agent, {
      persona: 'Personal',
      displayName: 'Alice',
      dwnEndpoints: ['https://fly.example/dwn'],
    })).rejects.toThrow(`Failed to publish DID ${did}`);

    expect(mocks.ensureRegistration).not.toHaveBeenCalled();
    expect(mocks.installModules).not.toHaveBeenCalled();
    expect(agent.identity.delete).toHaveBeenCalledWith({ didUri: did });
    expect(agent.did.delete).toHaveBeenCalledWith({ didUri: did, tenant: 'did:dht:agent' });
  });

  it('never deletes DID keys when unpublished-identity metadata cleanup fails', async () => {
    const did = 'did:dht:unpublished-retained';
    const agent = createAgent(did, { published: false });
    agent.identity.delete.mockRejectedValueOnce(new Error('identity store unavailable'));

    const creation = createIdentity(agent, {
      persona      : 'Personal',
      displayName  : 'Alice',
      dwnEndpoints : ['https://fly.example/dwn'],
    });

    await expect(creation).rejects.toBeInstanceOf(AggregateError);
    expect(agent.identity.delete).toHaveBeenCalledWith({ didUri: did });
    expect(agent.did.delete).not.toHaveBeenCalled();
  });

  it('retains a published identity and its keys when required module bootstrap fails', async () => {
    const did = 'did:dht:failed-bootstrap';
    const agent = createAgent(did);
    mocks.installModules.mockImplementationOnce(() =>
      Effect.fail(new Error('bootstrap failed'))
    );

    await expect(createIdentity(agent, {
      persona: 'Personal',
      displayName: 'Alice',
      dwnEndpoints: ['https://fly.example/dwn'],
    })).rejects.toThrow('bootstrap failed');

    expect(agent.sync.ensureIdentityOptions).not.toHaveBeenCalled();
    expect(mocks.profileRepo.profile.set).not.toHaveBeenCalled();
    expect(agent.identity.delete).not.toHaveBeenCalled();
    expect(agent.did.delete).not.toHaveBeenCalled();
  });

  it('retains a published identity and its keys when tenant registration fails', async () => {
    const did = 'did:dht:registration-pending';
    const agent = createAgent(did);
    mocks.ensureRegistration.mockImplementationOnce(() =>
      Effect.fail(new Error('registration failed'))
    );

    await expect(createIdentity(agent, {
      persona: 'Personal',
      displayName: 'Alice',
      dwnEndpoints: ['https://fly.example/dwn'],
    })).rejects.toThrow('registration failed');

    expect(agent.identity.delete).not.toHaveBeenCalled();
    expect(agent.did.delete).not.toHaveBeenCalled();
    expect(mocks.installModules).not.toHaveBeenCalled();
    expect(agent.sync.ensureIdentityOptions).not.toHaveBeenCalled();

    await updateDwnEndpoints(agent, {
      did,
      endpoints: ['https://fly.example/dwn'],
    });
    expect(mocks.ensureRegistration).toHaveBeenLastCalledWith(
      ['https://fly.example/dwn'],
      [did],
    );
  });

  it('retains and exposes a published identity when profile setup fails', async () => {
    const did = 'did:dht:profile-pending';
    const agent = createAgent(did);
    mocks.profileRepo.profile.set.mockRejectedValueOnce(new Error('profile write failed'));

    const creation = createIdentity(agent, {
      persona      : 'Personal',
      displayName  : 'Alice',
      dwnEndpoints : ['https://fly.example/dwn'],
    });

    await expect(creation).rejects.toMatchObject({
      name: 'PublishedIdentitySetupError',
      publishedIdentity: { did: { uri: did } },
    });
    expect(agent.identity.delete).not.toHaveBeenCalled();
    expect(agent.did.delete).not.toHaveBeenCalled();
    expect(agent.sync.ensureIdentityOptions).toHaveBeenCalled();
    expect(mocks.close).toHaveBeenCalledOnce();
  });

  it('prepares local modules and sync without re-registering an imported identity', async () => {
    const did = 'did:dht:imported';
    const agent = createAgent(did);

    await importIdentity(agent, { portableDid: { uri: did } });

    expect(mocks.installModules).toHaveBeenCalledWith(did);
    expect(mocks.ensureRegistration).not.toHaveBeenCalled();
    expect(agent.sync.ensureIdentityOptions).toHaveBeenCalledWith({
      did,
      options: {
        modules: [
          'https://identity.foundation/modules/profile',
          'https://identity.foundation/modules/connect',
        ],
      },
    });
    expect(mocks.calls).toEqual([
      'identity:import',
      'modules:install',
      'sync:ensure-options',
      'wallet:create',
    ]);
    expect(mocks.close).toHaveBeenCalledOnce();
  });

  it('retains imported DID keys when identity metadata rollback fails', async () => {
    const did = 'did:dht:import-rollback-pending';
    const agent = createAgent(did);
    mocks.installModules.mockImplementationOnce(() =>
      Effect.fail(new Error('module setup failed'))
    );
    agent.identity.delete.mockRejectedValueOnce(new Error('identity store unavailable'));

    const importing = importIdentity(agent, {
      portableDid: { uri: did, document: { id: did } },
    });

    await expect(importing).rejects.toBeInstanceOf(AggregateError);
    expect(agent.identity.delete).toHaveBeenCalledWith({ didUri: did });
    expect(agent.did.delete).not.toHaveBeenCalled();
  });

  it('keeps ordinary duplicate file imports rejected', async () => {
    const did = 'did:dht:imported';
    const agent = createAgent(did);
    agent.identity.get.mockResolvedValue({ did: { uri: did } });

    await expect(importIdentity(agent, {
      portableDid: { uri: did, document: { id: did } },
    })).rejects.toThrow('Identity already exists');

    expect(agent.identity.import).not.toHaveBeenCalled();
  });

  it('normalizes uploaded profile image Files to typed Blobs', async () => {
    const did = 'did:dht:new';
    const agent = createAgent(did);
    const avatar = new File(['avatar'], 'avatar.jpg', { type: 'image/jpeg' });

    await createIdentity(agent, {
      persona: 'Personal',
      displayName: 'Alice',
      avatar,
      dwnEndpoints: ['https://fly.example/dwn'],
    });

    expect(mocks.profileRepo.profile.avatar.set).toHaveBeenCalledWith(
      'profile-context',
      expect.objectContaining({
        within: 'profile-context',
      }),
    );

    const avatarWrite = mocks.profileRepo.profile.avatar.set.mock.calls[0][1];
    expect(avatarWrite.data).toBeInstanceOf(Blob);
    expect(avatarWrite.data).not.toBeInstanceOf(File);
    expect(avatarWrite.data.type).toBe('image/jpeg');
  });

  it('registers the requested endpoint list before applying it', async () => {
    const did = 'did:dht:existing';
    const agent = createAgent(did);

    await updateDwnEndpoints(agent, {
      did,
      endpoints: ['https://DWN.example/path/'],
    });

    expect(agent.identity.setDwnEndpoints).toHaveBeenCalledWith({
      didUri: did,
      endpoints: ['https://dwn.example/path'],
    });
    expect(mocks.ensureRegistration).toHaveBeenCalledWith(
      ['https://dwn.example/path'],
      [did],
    );
    expect(mocks.calls).toEqual([
      'registration:ensure',
      'identity:setDwnEndpoints',
    ]);
  });

  it('re-registers an existing endpoint idempotently before applying it', async () => {
    const did = 'did:dht:existing';
    const agent = createAgent(did);

    await updateDwnEndpoints(agent, {
      did,
      endpoints: ['https://DWN.example/path/'],
    });

    expect(mocks.ensureRegistration).toHaveBeenCalledWith(
      ['https://dwn.example/path'],
      [did],
    );
    expect(agent.identity.setDwnEndpoints).toHaveBeenCalledWith({
      didUri: did,
      endpoints: ['https://dwn.example/path'],
    });
  });

  it('registers every retained endpoint when endpoints are removed or reordered', async () => {
    const did = 'did:dht:existing';
    const agent = createAgent(did);

    await updateDwnEndpoints(agent, {
      did,
      endpoints: ['https://dwn-c.example', 'https://dwn-a.example'],
    });

    expect(mocks.ensureRegistration).toHaveBeenCalledWith(
      ['https://dwn-c.example', 'https://dwn-a.example'],
      [did],
    );
    expect(agent.identity.setDwnEndpoints).toHaveBeenCalledWith({
      didUri: did,
      endpoints: ['https://dwn-c.example', 'https://dwn-a.example'],
    });
  });

  it('registers every requested endpoint without consulting the resolver cache', async () => {
    const did = 'did:dht:existing';
    const agent = createAgent(did);
    agent.dwn.getRemoteDwnEndpointUrls.mockResolvedValue(['https://dwn-a.example']);

    await updateDwnEndpoints(agent, {
      did,
      endpoints: [
        'https://DWN-A.example/',
        'https://dwn-b.example/',
        'https://dwn-c.example',
      ],
    });

    expect(mocks.ensureRegistration).toHaveBeenCalledWith(
      ['https://dwn-a.example', 'https://dwn-b.example', 'https://dwn-c.example'],
      [did],
    );
    expect(agent.dwn.getRemoteDwnEndpointUrls).not.toHaveBeenCalled();
    expect(agent.identity.setDwnEndpoints).toHaveBeenCalledWith({
      didUri: did,
      endpoints: [
        'https://dwn-a.example',
        'https://dwn-b.example',
        'https://dwn-c.example',
      ],
    });
  });

  it('does not publish endpoint changes when tenant registration fails', async () => {
    const did = 'did:dht:existing';
    const agent = createAgent(did);
    mocks.ensureRegistration.mockImplementationOnce(() =>
      Effect.fail(new Error('registration failed'))
    );

    await expect(updateDwnEndpoints(agent, {
      did,
      endpoints: ['https://unavailable.example/dwn'],
    })).rejects.toThrow('registration failed');

    expect(agent.identity.setDwnEndpoints).not.toHaveBeenCalled();
  });

  it('updates profile images through the typed singleton API when the MIME type changes', async () => {
    const did = 'did:dht:existing';
    const agent = createAgent(did);
    const avatar = new File(['avatar'], 'avatar.webp', { type: 'image/webp' });

    await updateIdentityProfile(agent, {
      did,
      displayName: 'Alice',
      avatar,
    });

    expect(mocks.profileRepo.profile.avatar.get).not.toHaveBeenCalled();
    expect(mocks.profileRepo.profile.avatar.set).toHaveBeenCalledWith(
      'profile-context',
      expect.objectContaining({
        within: 'profile-context',
      }),
    );
    const avatarWrite = mocks.profileRepo.profile.avatar.set.mock.calls[0][1];
    expect(avatarWrite.data.type).toBe('image/webp');
    expect(agent.sync.sync).toHaveBeenCalledWith('push', { did });
    expect(mocks.close).toHaveBeenCalledOnce();
  });

  it('explicitly deletes a profile image when it is removed', async () => {
    const did = 'did:dht:existing';
    const agent = createAgent(did);
    const existingAvatar = { delete: vi.fn(async () => undefined) };
    mocks.profileRepo.profile.avatar.get.mockResolvedValueOnce(existingAvatar);

    await updateIdentityProfile(agent, {
      did,
      displayName: 'Alice',
      avatar: null,
    });

    expect(mocks.profileRepo.profile.avatar.get).toHaveBeenCalledWith('profile-context');
    expect(existingAvatar.delete).toHaveBeenCalledOnce();
    expect(mocks.profileRepo.profile.avatar.set).not.toHaveBeenCalled();
  });

  it('rejects unsupported profile image types with a supported-format message', async () => {
    const did = 'did:dht:existing';
    const agent = createAgent(did);
    const avatar = new File(['avatar'], 'avatar.svg', { type: 'image/svg+xml' });

    await expect(updateIdentityProfile(agent, {
      did,
      displayName: 'Alice',
      avatar,
    })).rejects.toThrow('Avatar image must be a PNG, JPEG, GIF, or WebP image.');

    expect(mocks.profileRepo.profile.avatar.set).not.toHaveBeenCalled();
  });

  it('persists a trimmed persona rename via setMetadataName and skips redundant writes when unchanged or blank', async () => {
    const did = 'did:dht:existing';
    const agent = createAgent(did);
    agent.identity.get.mockResolvedValueOnce({ metadata: { name: 'Personal' } } as never);

    await updateIdentityProfile(agent, {
      did,
      persona     : '  Work  ',
      displayName : 'Alice',
    });

    expect(agent.identity.setMetadataName).toHaveBeenCalledTimes(1);
    expect(agent.identity.setMetadataName).toHaveBeenCalledWith({
      didUri : did,
      name   : 'Work',
    });

    // Retry safety: if live metadata already matches the trimmed persona, skip setMetadataName.
    agent.identity.setMetadataName.mockClear();
    agent.identity.get.mockResolvedValueOnce({ metadata: { name: 'Work' } } as never);
    await updateIdentityProfile(agent, {
      did,
      persona     : 'Work',
      displayName : 'Alice',
    });
    expect(agent.identity.setMetadataName).not.toHaveBeenCalled();

    // Blank or omitted persona must not invoke setMetadataName.
    await updateIdentityProfile(agent, {
      did,
      persona     : '   ',
      displayName : 'Alice',
    });
    expect(agent.identity.setMetadataName).not.toHaveBeenCalled();

    // If identity.get fails transiently, still attempt setMetadataName.
    agent.identity.get.mockRejectedValueOnce(new Error('lookup unavailable'));
    await updateIdentityProfile(agent, {
      did,
      persona     : 'Gaming',
      displayName : 'Alice',
    });
    expect(agent.identity.setMetadataName).toHaveBeenCalledWith({
      didUri : did,
      name   : 'Gaming',
    });
  });

  it('fails BEFORE identity.create on missing ToS, blind-token+ToS, missing blindToken metadata, or missing credits (0 leaked DIDs)', async () => {
    const agent = createAgent('did:dht:never-leaked') as ReturnType<typeof createAgent> & {
      secrets: { get: ReturnType<typeof vi.fn>; put: ReturnType<typeof vi.fn> };
      rpc: { getServerInfo: ReturnType<typeof vi.fn> };
    };
    agent.secrets = { get: vi.fn(async () => undefined), put: vi.fn(async () => undefined) };
    agent.rpc = {
      getServerInfo: vi.fn(async () => ({ registrationRequirements: ['proof-of-work-sha256-v0', 'terms-of-service'] })),
    };

    await expect(createIdentity(agent, { persona: 'P', displayName: 'A', dwnEndpoints: ['https://tos.example'] }))
      .rejects.toThrow(/Terms of service acceptance is required/i);
    expect(agent.identity.create).not.toHaveBeenCalled();

    agent.rpc.getServerInfo.mockResolvedValueOnce({ registrationRequirements: ['blind-token-v1', 'terms-of-service'] });
    await expect(createIdentity(agent, { persona: 'P', displayName: 'A', dwnEndpoints: ['https://bt-tos.example'] }))
      .rejects.toThrow(/not supported/i);
    expect(agent.identity.create).not.toHaveBeenCalled();

    // Missing blindToken metadata in both rpc.getServerInfo and direct GET /info -> 0 leaked DIDs.
    agent.rpc.getServerInfo.mockResolvedValueOnce({ registrationRequirements: ['blind-token-v1'] });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ registrationRequirements: ['blind-token-v1'] }), { status: 200 }),
    );
    try {
      await expect(createIdentity(agent, { persona: 'P', displayName: 'A', dwnEndpoints: ['https://nometa.example'] }))
        .rejects.toThrow(/blindToken metadata/i);
    } finally { fetchSpy.mockRestore(); }
    expect(agent.identity.create).not.toHaveBeenCalled();

    // Direct GET /info returns valid blindToken when rpc.getServerInfo strips it -> blocks before identity.create when credits missing.
    const mintConfig = {
      version: 1, issuer: 'https://mint.enbox.id', suite: 'RSABSSA-SHA384-PSS-Randomized', creditValueUsdCents: 25,
      mintDenominations: [{ unit: 'c1', credits: 1 }],
      tariffs: [
        { aud: 'dwn-cf-east', unit: 'storage-50mb-1yr', credits: 1 },
        { aud: 'dwn-expensive', unit: 'storage-100mb-1yr', credits: 2 },
      ],
      currentEpoch: '2026-Q4', issuedAt: '2026-10-01T00:00:00.000Z',
      keys: [
        { kty: 'RSA', n: 'n', e: 'AQAB', alg: 'PS384', use: 'sig', kid: 'dwn-cf-east:storage-50mb-1yr:2026-Q4', aud: 'dwn-cf-east', unit: 'storage-50mb-1yr', epoch: '2026-Q4', notAfter: '2027-01-01T00:00:00.000Z', redeemBefore: '2028-01-01T00:00:00.000Z', active: true },
        { kty: 'RSA', n: 'n', e: 'AQAB', alg: 'PS384', use: 'sig', kid: 'dwn-expensive:storage-100mb-1yr:2026-Q4', aud: 'dwn-expensive', unit: 'storage-100mb-1yr', epoch: '2026-Q4', notAfter: '2027-01-01T00:00:00.000Z', redeemBefore: '2028-01-01T00:00:00.000Z', active: true },
      ],
    };
    agent.rpc.getServerInfo.mockResolvedValueOnce({ registrationRequirements: ['blind-token-v1'] });
    const fallbackSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input).endsWith('/.well-known/mint-config.json')) {
        return new Response(JSON.stringify(mintConfig), { status: 200 });
      }
      return new Response(JSON.stringify({
        registrationRequirements: ['blind-token-v1'],
        blindToken: {
          audience: 'dwn-cf-east', issuerUrls: ['https://mint.enbox.id'],
          units: [{ unit: 'storage-50mb-1yr', bytes: 52_428_800, durationSeconds: 31_536_000 }],
        },
      }), { status: 200 });
    });
    try {
      await expect(createIdentity(agent, { persona: 'P', displayName: 'A', dwnEndpoints: ['https://fallback.example'] }))
        .rejects.toThrow(/Insufficient credits/i);
    } finally { fallbackSpy.mockRestore(); }
    expect(agent.identity.create).not.toHaveBeenCalled();

    // Finding #3: 2-credit mint tariff with only 1 credit in vault fails preflight BEFORE identity.create (0 leaked DIDs).
    const { BLIND_TOKENS_SECRET_KEY } = await import('../../blind-token-vault');
    const vaultBytes = new TextEncoder().encode(JSON.stringify({
      version: 1, mintUrl: 'https://mint.enbox.id',
      mintCredits: [{ kid: 'mint:c1:2026-Q4', msg: 'm1', sig: 's1', credits: 1, addedAt: '2026-11-23T00:00:00.000Z' }],
      serviceTokens: {},
    }));
    agent.secrets.get.mockImplementation(async (k: string) => (k === BLIND_TOKENS_SECRET_KEY ? vaultBytes : undefined));
    agent.rpc.getServerInfo.mockResolvedValueOnce({
      registrationRequirements: ['blind-token-v1'],
      blindToken: {
        audience: 'dwn-expensive', issuerUrls: ['https://mint.enbox.id'],
        units: [{ unit: 'storage-100mb-1yr', bytes: 104_857_600, durationSeconds: 31_536_000 }],
      },
    });
    const tariffSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input).endsWith('/.well-known/mint-config.json')) {
        return new Response(JSON.stringify(mintConfig), { status: 200 });
      }
      return new Response('missing', { status: 404 });
    });
    try {
      await expect(createIdentity(agent, { persona: 'P', displayName: 'A', dwnEndpoints: ['https://expensive.example'] }))
        .rejects.toThrow(/Insufficient credits: need 2, have 1/i);
    } finally { tariffSpy.mockRestore(); }
    expect(agent.identity.create).not.toHaveBeenCalled();

    // High #2: Mint outage (503) blocks identity creation BEFORE DID publication when a fresh mint exchange is needed.
    agent.rpc.getServerInfo.mockResolvedValueOnce({
      registrationRequirements: ['blind-token-v1'],
      blindToken: {
        audience: 'dwn-expensive', issuerUrls: ['https://mint.enbox.id'],
        units: [{ unit: 'storage-100mb-1yr', bytes: 104_857_600, durationSeconds: 31_536_000 }],
      },
    });
    const outageSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('unavailable', { status: 503 }));
    try {
      await expect(createIdentity(agent, { persona: 'P', displayName: 'A', dwnEndpoints: ['https://outage.example'] }))
        .rejects.toThrow(/Unable to verify storage pricing/i);
    } finally { outageSpy.mockRestore(); }
    expect(agent.identity.create).not.toHaveBeenCalled();

    // High #2 preservation: When vault already holds a matching service token, mint 503 does NOT block identity creation.
    const serviceVaultBytes = new TextEncoder().encode(JSON.stringify({
      version: 1, mintUrl: 'https://mint.enbox.id',
      mintCredits: [],
      serviceTokens: {
        'dwn-expensive': [{ kid: 'dwn-expensive:storage-100mb-1yr:2026-Q4', msg: 'sm1', sig: 'ss1', credits: 2, addedAt: '2026-11-23T00:00:00.000Z' }],
      },
    }));
    agent.secrets.get.mockImplementation(async (k: string) => (k === BLIND_TOKENS_SECRET_KEY ? serviceVaultBytes : undefined));
    agent.rpc.getServerInfo.mockResolvedValueOnce({
      registrationRequirements: ['blind-token-v1'],
      blindToken: {
        audience: 'dwn-expensive', issuerUrls: ['https://mint.enbox.id'],
        units: [{ unit: 'storage-100mb-1yr', bytes: 104_857_600, durationSeconds: 31_536_000 }],
      },
    });
    const serviceOutageSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('unavailable', { status: 503 }));
    try {
      await expect(createIdentity(agent, { persona: 'P', displayName: 'A', dwnEndpoints: ['https://outage.example'] }))
        .resolves.toMatchObject({ did: { uri: 'did:dht:never-leaked' } });
    } finally { serviceOutageSpy.mockRestore(); }
    expect(agent.identity.create).toHaveBeenCalledOnce();
  });
});
