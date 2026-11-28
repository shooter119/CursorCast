using System;
using System.Security.Cryptography;
using System.Text;

namespace CursorCast.Crypto
{
    public sealed class RequestSigner
    {
        public const string HeaderRole = "X-CC-Role";
        public const string HeaderTimestamp = "X-CC-Timestamp";
        public const string HeaderNonce = "X-CC-Nonce";
        public const string HeaderSignature = "X-CC-Signature";
        public const string RoleDesktop = "desktop";

        private readonly byte[] _authKey;

        public RequestSigner(byte[] authKey)
        {
            if (authKey == null || authKey.Length != 32)
                throw new ArgumentException("Auth key must be 32 bytes.", nameof(authKey));

            _authKey = new byte[32];
            Buffer.BlockCopy(authKey, 0, _authKey, 0, 32);
        }

        public static string ComputeSignature(
            byte[] authKey,
            string method,
            string path,
            string timestamp,
            string nonce,
            byte[] bodyBytes)
        {
            byte[] body = bodyBytes ?? new byte[0];
            string bodySha256Hex;
            using (var sha = SHA256.Create())
            {
                bodySha256Hex = Hkdf.ToHexLower(sha.ComputeHash(body));
            }

            string canonical = method.ToUpperInvariant()
                + "\n" + path
                + "\n" + timestamp
                + "\n" + nonce
                + "\n" + bodySha256Hex;

            using (var hmac = new HMACSHA256(authKey))
            {
                byte[] sig = hmac.ComputeHash(Encoding.UTF8.GetBytes(canonical));
                return Hkdf.ToHexLower(sig);
            }
        }

        public string Sign(string method, string path, string timestamp, string nonce, byte[] bodyBytes)
        {
            return ComputeSignature(_authKey, method, path, timestamp, nonce, bodyBytes);
        }

        public static string GenerateNonce()
        {
            byte[] buf = new byte[16];
            using (var rng = RandomNumberGenerator.Create())
            {
                rng.GetBytes(buf);
            }
            return Hkdf.ToHexLower(buf);
        }
    }
}
