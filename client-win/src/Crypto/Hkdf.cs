using System;
using System.Security.Cryptography;
using System.Text;

namespace CursorCast.Crypto
{
    public static class Hkdf
    {
        public const string SaltString = "cursorcast-v1";
        public const string InfoAuth = "relay-hmac-auth";
        public const string InfoEnc = "e2ee-aes-256-gcm";

        /// <summary>
        /// RFC 5869 HKDF-SHA256 using only .NET Framework BCL.
        /// </summary>
        public static byte[] DeriveSha256(byte[] ikm, byte[] salt, byte[] info, int outputLength)
        {
            if (ikm == null || ikm.Length == 0)
                throw new ArgumentException("IKM must not be empty.", nameof(ikm));
            if (outputLength <= 0 || outputLength > 255 * 32)
                throw new ArgumentOutOfRangeException(nameof(outputLength));

            byte[] effectiveSalt = (salt != null && salt.Length > 0) ? salt : new byte[32];
            byte[] effectiveInfo = info ?? new byte[0];

            byte[] prk;
            using (var extractHmac = new HMACSHA256(effectiveSalt))
            {
                prk = extractHmac.ComputeHash(ikm);
            }

            byte[] okm = new byte[outputLength];
            byte[] previousT = new byte[0];
            int offset = 0;
            byte counter = 1;

            using (var expandHmac = new HMACSHA256(prk))
            {
                while (offset < outputLength)
                {
                    byte[] input = new byte[previousT.Length + effectiveInfo.Length + 1];
                    Buffer.BlockCopy(previousT, 0, input, 0, previousT.Length);
                    Buffer.BlockCopy(effectiveInfo, 0, input, previousT.Length, effectiveInfo.Length);
                    input[input.Length - 1] = counter;

                    previousT = expandHmac.ComputeHash(input);
                    int toCopy = Math.Min(previousT.Length, outputLength - offset);
                    Buffer.BlockCopy(previousT, 0, okm, offset, toCopy);
                    offset += toCopy;
                    counter++;
                }
            }

            return okm;
        }

        public static void DeriveKeys(byte[] masterKey, out byte[] kAuth, out byte[] kEnc)
        {
            if (masterKey == null || masterKey.Length != 32)
                throw new ArgumentException("Master key must be exactly 32 bytes.", nameof(masterKey));

            byte[] salt = Encoding.UTF8.GetBytes(SaltString);
            kAuth = DeriveSha256(masterKey, salt, Encoding.UTF8.GetBytes(InfoAuth), 32);
            kEnc = DeriveSha256(masterKey, salt, Encoding.UTF8.GetBytes(InfoEnc), 32);
        }

        public static string Base64UrlEncode(byte[] data)
        {
            return Convert.ToBase64String(data)
                .Replace('+', '-')
                .Replace('/', '_')
                .TrimEnd('=');
        }

        public static byte[] Base64UrlDecode(string input)
        {
            if (string.IsNullOrWhiteSpace(input))
                throw new FormatException("Base64URL input is empty.");

            string normalized = input.Trim().Replace('-', '+').Replace('_', '/');
            int mod = normalized.Length % 4;
            if (mod == 2) normalized += "==";
            else if (mod == 3) normalized += "=";
            else if (mod == 1) throw new FormatException("Invalid Base64URL length.");

            return Convert.FromBase64String(normalized);
        }

        public static string ToHexLower(byte[] data)
        {
            var sb = new StringBuilder(data.Length * 2);
            for (int i = 0; i < data.Length; i++)
            {
                sb.Append(data[i].ToString("x2"));
            }
            return sb.ToString();
        }
    }
}
