using System;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;

namespace CursorCast.Crypto
{
    /// <summary>
    /// Zero-dependency AES-256-GCM via Windows CNG (bcrypt.dll) P/Invoke for .NET Framework 4.8.
    /// </summary>
    public static class AesGcmCng
    {
        private const string BCRYPT_AES_ALGORITHM = "AES";
        private const string BCRYPT_CHAINING_MODE = "ChainingMode";
        private const string BCRYPT_CHAIN_MODE_GCM = "ChainingModeGCM";
        private const int BCRYPT_AUTHENTICATED_CIPHER_MODE_INFO_VERSION = 1;
        private const int TagLength = 16;
        private const int NonceLength = 12;

        [StructLayout(LayoutKind.Sequential)]
        private struct BCRYPT_AUTHENTICATED_CIPHER_MODE_INFO
        {
            public int cbSize;
            public int dwInfoVersion;
            public IntPtr pbNonce;
            public int cbNonce;
            public IntPtr pbAuthData;
            public int cbAuthData;
            public IntPtr pbTag;
            public int cbTag;
            public IntPtr pbMacContext;
            public int cbMacContext;
            public int cbAAD;
            public long cbData;
            public int dwFlags;
        }

        [DllImport("bcrypt.dll", CharSet = CharSet.Unicode)]
        private static extern int BCryptOpenAlgorithmProvider(
            out IntPtr phAlgorithm,
            string pszAlgId,
            string pszImplementation,
            uint dwFlags);

        [DllImport("bcrypt.dll")]
        private static extern int BCryptCloseAlgorithmProvider(IntPtr hAlgorithm, uint dwFlags);

        [DllImport("bcrypt.dll", CharSet = CharSet.Unicode)]
        private static extern int BCryptSetProperty(
            IntPtr hObject,
            string pszProperty,
            byte[] pbInput,
            int cbInput,
            uint dwFlags);

        [DllImport("bcrypt.dll")]
        private static extern int BCryptGenerateSymmetricKey(
            IntPtr hAlgorithm,
            out IntPtr phKey,
            IntPtr pbKeyObject,
            int cbKeyObject,
            byte[] pbSecret,
            int cbSecret,
            uint dwFlags);

        [DllImport("bcrypt.dll")]
        private static extern int BCryptDestroyKey(IntPtr hKey);

        [DllImport("bcrypt.dll")]
        private static extern int BCryptDecrypt(
            IntPtr hKey,
            byte[] pbInput,
            int cbInput,
            ref BCRYPT_AUTHENTICATED_CIPHER_MODE_INFO pPaddingInfo,
            byte[] pbIV,
            int cbIV,
            byte[] pbOutput,
            int cbOutput,
            out int pcbResult,
            uint dwFlags);

        public static byte[] Decrypt(byte[] key, byte[] nonce, byte[] ciphertextWithTag, byte[] aad)
        {
            if (key == null || key.Length != 32)
                throw new ArgumentException("AES-256 key must be 32 bytes.", nameof(key));
            if (nonce == null || nonce.Length != NonceLength)
                throw new ArgumentException("AES-GCM nonce must be 12 bytes.", nameof(nonce));
            if (ciphertextWithTag == null || ciphertextWithTag.Length < TagLength)
                throw new CryptographicException("Ciphertext too short to contain GCM tag.");

            int cipherLen = ciphertextWithTag.Length - TagLength;
            byte[] cipher = new byte[cipherLen];
            byte[] tag = new byte[TagLength];
            Buffer.BlockCopy(ciphertextWithTag, 0, cipher, 0, cipherLen);
            Buffer.BlockCopy(ciphertextWithTag, cipherLen, tag, 0, TagLength);

            IntPtr hAlg = IntPtr.Zero;
            IntPtr hKey = IntPtr.Zero;
            GCHandle nonceHandle = default(GCHandle);
            GCHandle tagHandle = default(GCHandle);
            GCHandle aadHandle = default(GCHandle);

            try
            {
                int status = BCryptOpenAlgorithmProvider(out hAlg, BCRYPT_AES_ALGORITHM, null, 0);
                if (status != 0)
                    throw new CryptographicException("BCryptOpenAlgorithmProvider failed: 0x" + status.ToString("X8"));

                byte[] modeBytes = Encoding.Unicode.GetBytes(BCRYPT_CHAIN_MODE_GCM + "\0");
                status = BCryptSetProperty(hAlg, BCRYPT_CHAINING_MODE, modeBytes, modeBytes.Length, 0);
                if (status != 0)
                    throw new CryptographicException("BCryptSetProperty(GCM) failed: 0x" + status.ToString("X8"));

                status = BCryptGenerateSymmetricKey(hAlg, out hKey, IntPtr.Zero, 0, key, key.Length, 0);
                if (status != 0)
                    throw new CryptographicException("BCryptGenerateSymmetricKey failed: 0x" + status.ToString("X8"));

                nonceHandle = GCHandle.Alloc(nonce, GCHandleType.Pinned);
                tagHandle = GCHandle.Alloc(tag, GCHandleType.Pinned);

                var authInfo = new BCRYPT_AUTHENTICATED_CIPHER_MODE_INFO
                {
                    cbSize = Marshal.SizeOf(typeof(BCRYPT_AUTHENTICATED_CIPHER_MODE_INFO)),
                    dwInfoVersion = BCRYPT_AUTHENTICATED_CIPHER_MODE_INFO_VERSION,
                    pbNonce = nonceHandle.AddrOfPinnedObject(),
                    cbNonce = nonce.Length,
                    pbTag = tagHandle.AddrOfPinnedObject(),
                    cbTag = tag.Length
                };

                if (aad != null && aad.Length > 0)
                {
                    aadHandle = GCHandle.Alloc(aad, GCHandleType.Pinned);
                    authInfo.pbAuthData = aadHandle.AddrOfPinnedObject();
                    authInfo.cbAuthData = aad.Length;
                }

                byte[] plaintext = new byte[cipherLen];
                int decryptedBytes;
                status = BCryptDecrypt(
                    hKey,
                    cipher,
                    cipher.Length,
                    ref authInfo,
                    null,
                    0,
                    plaintext,
                    plaintext.Length,
                    out decryptedBytes,
                    0);

                if (status != 0)
                    throw new CryptographicException("AES-GCM authentication/decryption failed: 0x" + status.ToString("X8"));

                if (decryptedBytes != plaintext.Length)
                {
                    byte[] trimmed = new byte[decryptedBytes];
                    Buffer.BlockCopy(plaintext, 0, trimmed, 0, decryptedBytes);
                    return trimmed;
                }
                return plaintext;
            }
            finally
            {
                if (aadHandle.IsAllocated) aadHandle.Free();
                if (tagHandle.IsAllocated) tagHandle.Free();
                if (nonceHandle.IsAllocated) nonceHandle.Free();
                if (hKey != IntPtr.Zero) BCryptDestroyKey(hKey);
                if (hAlg != IntPtr.Zero) BCryptCloseAlgorithmProvider(hAlg, 0);
            }
        }
    }
}
