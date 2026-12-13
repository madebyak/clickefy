/**
 * What to do when Clerk says a sign-in is not finished yet.
 *
 * A correct password is not always the end: Clerk asks for a second step
 * when the account has two-factor on, and — on its own initiative — when
 * a password is used on a device it has not seen before. A phone that
 * has just installed the app is exactly that, so this is the FIRST thing
 * a new user (or an App Store reviewer with the demo account) can meet.
 * The app used to answer with an error and no way forward.
 *
 * Shared by the password screen and the code screen, because the same
 * question comes up after either.
 */

/** Which code the verify screen is collecting. */
export type SignInStep =
  /** The emailed code that IS the sign-in (passwordless). */
  | 'first'
  /** An emailed code that confirms a sign-in already half done. */
  | 'second_email'
  /** A code from the user's authenticator app. Nothing is sent. */
  | 'second_totp';

interface SecondFactorCapable {
  supportedSecondFactors?: Array<{ strategy: string; emailAddressId?: string }> | null;
  prepareSecondFactor: (params: { strategy: 'email_code'; emailAddressId?: string }) => Promise<unknown>;
}

/**
 * Start the second step, preferring the emailed code (it needs nothing
 * the user may not have to hand). Returns the step the verify screen
 * should collect, or null when the account's only second factors are
 * ones this app cannot take — the caller then says so.
 */
export async function beginSecondFactor(signIn: SecondFactorCapable): Promise<SignInStep | null> {
  const factors = signIn.supportedSecondFactors ?? [];
  const email = factors.find((f) => f.strategy === 'email_code');
  if (email) {
    await signIn.prepareSecondFactor({
      strategy: 'email_code',
      ...(email.emailAddressId ? { emailAddressId: email.emailAddressId } : {}),
    });
    return 'second_email';
  }
  if (factors.some((f) => f.strategy === 'totp')) return 'second_totp';
  return null;
}

/** The `factor` route param the verify screen reads. */
export function stepToParam(step: SignInStep): 'first' | 'second' | 'totp' {
  return step === 'second_email' ? 'second' : step === 'second_totp' ? 'totp' : 'first';
}

export function paramToStep(param: string | undefined): SignInStep {
  return param === 'second' ? 'second_email' : param === 'totp' ? 'second_totp' : 'first';
}
