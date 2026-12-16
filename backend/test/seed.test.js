import './setupEnv.js';
import { assertDemoSeedAllowed } from '../src/scripts/seedDemoUsers.js';
import { assertAdminSeedAllowed } from '../src/scripts/seedAdmin.js';

const strong = {
  DEMO_APP_ADMIN_PASSWORD: 'local-app-admin-pass',
  DEMO_CUSTOMER_PASSWORD: 'local-customer-pass',
  DEMO_LEGACY_ADMIN_PASSWORD: 'local-legacy-admin-pass',
};

describe('demo and admin seed guards', () => {
  test('demo seed refuses production even with the flag', () => {
    expect(() =>
      assertDemoSeedAllowed({
        NODE_ENV: 'production',
        ALLOW_DEMO_SEED: 'true',
        ...strong,
      })
    ).toThrow(/development/);
  });

  test('demo seed refuses development without ALLOW_DEMO_SEED', () => {
    expect(() =>
      assertDemoSeedAllowed({
        NODE_ENV: 'development',
        ...strong,
      })
    ).toThrow(/ALLOW_DEMO_SEED/);
  });

  test('demo seed refuses the old hardcoded passwords', () => {
    expect(() =>
      assertDemoSeedAllowed({
        NODE_ENV: 'development',
        ALLOW_DEMO_SEED: 'true',
        ...strong,
        DEMO_APP_ADMIN_PASSWORD: '123456',
      })
    ).toThrow(/weak password/);
    expect(() =>
      assertDemoSeedAllowed({
        NODE_ENV: 'development',
        ALLOW_DEMO_SEED: 'true',
        ...strong,
        DEMO_LEGACY_ADMIN_PASSWORD: '0000',
      })
    ).toThrow(/weak password/);
  });

  test('demo seed accepts explicit env passwords and does not invent 123456', () => {
    const result = assertDemoSeedAllowed({
      NODE_ENV: 'development',
      ALLOW_DEMO_SEED: 'true',
      ...strong,
    });
    expect(result.passwords).toEqual({
      appAdmin: 'local-app-admin-pass',
      customer: 'local-customer-pass',
      legacyAdmin: 'local-legacy-admin-pass',
    });
    expect(JSON.stringify(result)).not.toContain('123456');
    expect(JSON.stringify(result)).not.toContain('0000');
  });

  test('admin seed requires a password from the environment', () => {
    expect(() =>
      assertAdminSeedAllowed({
        NODE_ENV: 'development',
        ADMIN_EMAIL: 'admin@daytoday.example',
      })
    ).toThrow(/ADMIN_PASSWORD/);
    expect(() =>
      assertAdminSeedAllowed({
        NODE_ENV: 'production',
        ADMIN_EMAIL: 'admin@daytoday.example',
        ADMIN_PASSWORD: 'a-real-admin-password',
      })
    ).toThrow(/ALLOW_ADMIN_SEED/);
    expect(() =>
      assertAdminSeedAllowed({
        NODE_ENV: 'development',
        ADMIN_EMAIL: 'admin@daytoday.example',
        ADMIN_PASSWORD: 'ChangeMe123!',
      })
    ).toThrow(/weak password/);
    expect(
      assertAdminSeedAllowed({
        NODE_ENV: 'development',
        ADMIN_EMAIL: 'admin@daytoday.example',
        ADMIN_PASSWORD: 'a-real-admin-password',
      }).password
    ).toBe('a-real-admin-password');
  });
});
