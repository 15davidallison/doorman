/** Turns what someone typed into an E.164 number, or undefined if it isn't one doorman should text. */
export type PhoneParser = (input: string) => string | undefined;

/**
 * US and Canada (NANP) numbers only: 10 digits, or 11 with a leading 1, in any common format. The area code and
 * exchange can't start with 0 or 1.
 */
export const usPhone: PhoneParser = (input) => {
  if (typeof input !== "string" || input.length > 32) return undefined;
  if (/[^\d\s()+.-]/.test(input)) return undefined;
  let digits = input.replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("1")) digits = digits.slice(1);
  if (!/^[2-9]\d{2}[2-9]\d{6}$/.test(digits)) return undefined;
  return `+1${digits}`;
};

/** For logs and team lists: only the last four digits. */
export const maskPhone = (e164: string) => `…${e164.slice(-4)}`;
