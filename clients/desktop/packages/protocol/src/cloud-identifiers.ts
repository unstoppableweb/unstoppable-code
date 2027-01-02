import { z } from 'zod';

export const LowercaseUuidSchema = z
  .uuid()
  .refine(
    (value: string): boolean => value === value.toLowerCase(),
    'Expected a lower-case UUID',
  );
export const CloudAccountIdSchema = LowercaseUuidSchema;
export const CloudDeviceIdSchema = LowercaseUuidSchema;
export const CloudProjectIdSchema = LowercaseUuidSchema;
export const CloudOrganizationIdSchema = LowercaseUuidSchema;

export const CloudTimestampSchema = z.iso.datetime();
export const InstallationGenerationSchema = z.int().min(0).max(2_147_483_647);

const WINDOWS_DEVICE_NAME_PATTERN =
  /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[0-9¹²³]|LPT[0-9¹²³])(?:\.|$)/i;
const TRAILING_DOTS_AND_SPACES_PATTERN = /[. ]+$/;

export function isPortableFileName(name: string): boolean {
  return (
    name.length > 0 &&
    !TRAILING_DOTS_AND_SPACES_PATTERN.test(name) &&
    !WINDOWS_DEVICE_NAME_PATTERN.test(name)
  );
}

export function portableFileNameIdentity(name: string): string {
  return name.toLowerCase().replace(TRAILING_DOTS_AND_SPACES_PATTERN, '');
}
