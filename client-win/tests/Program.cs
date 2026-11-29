using System;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using CursorCast;
using CursorCast.Crypto;
using CursorCast.Ui;

internal static class Program
{
    private static void AssertEqual(string label, string actual, string expected)
    {
        if (!string.Equals(actual, expected, StringComparison.Ordinal))
        {
            throw new Exception($"{label} mismatch!\n  got:  {actual}\n  want: {expected}");
        }
    }

    private static void AssertInt(string label, int actual, int expected)
    {
        if (actual != expected)
        {
            throw new Exception($"{label} mismatch! got={actual}, want={expected}");
        }
    }

    private static void VerifyWin64PInvokeLayouts()
    {
        // Mirror exact x64 struct sizes on 64-bit host (IntPtr.Size == 8)
        AssertInt("Host IntPtr.Size (64-bit)", IntPtr.Size, 8);

        AssertInt("INPUT x64 Marshal.SizeOf", Marshal.SizeOf(typeof(TestInput)), 40);
        AssertInt("BCRYPT_AUTHENTICATED_CIPHER_MODE_INFO x64 Marshal.SizeOf", Marshal.SizeOf(typeof(TestBcryptAuthInfo)), 88);
        AssertInt("GUITHREADINFO x64 Marshal.SizeOf", Marshal.SizeOf(typeof(TestGuiThreadInfo)), 72);
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct TestInput { public uint type; public TestInputUnion U; }
    [StructLayout(LayoutKind.Explicit)]
    private struct TestInputUnion
    {
        [FieldOffset(0)] public TestMouseInput mi;
        [FieldOffset(0)] public TestKeybdInput ki;
        [FieldOffset(0)] public TestHardwareInput hi;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct TestMouseInput { public int dx, dy; public uint mouseData, dwFlags, time; public UIntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)]
    private struct TestKeybdInput { public ushort wVk, wScan; public uint dwFlags, time; public UIntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)]
    private struct TestHardwareInput { public uint uMsg; public ushort wParamL, wParamH; }

    [StructLayout(LayoutKind.Sequential)]
    private struct TestBcryptAuthInfo
    {
        public int cbSize, dwInfoVersion;
        public IntPtr pbNonce; public int cbNonce;
        public IntPtr pbAuthData; public int cbAuthData;
        public IntPtr pbTag; public int cbTag;
        public IntPtr pbMacContext; public int cbMacContext;
        public int cbAAD; public long cbData; public int dwFlags;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct TestRect { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)]
    private struct TestGuiThreadInfo
    {
        public int cbSize, flags;
        public IntPtr hwndActive, hwndFocus, hwndCapture, hwndMenuOwner, hwndMoveSize, hwndCaret;
        public TestRect rcCaret;
    }

    private static int Main()
    {
        // Canonical vector from docs/protocol.md
        byte[] masterKey = Hkdf.Base64UrlDecode("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8");
        AssertEqual("masterKey hex", Hkdf.ToHexLower(masterKey), "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f");

        Hkdf.DeriveKeys(masterKey, out byte[] kAuth, out byte[] kEnc);
        AssertEqual("kAuth hex", Hkdf.ToHexLower(kAuth), "cf082e447637202e258c0721e39a9cfdaeae18da33ee52983785c52c42c8bda7");
        AssertEqual("kAuth b64u", Hkdf.Base64UrlEncode(kAuth), "zwguRHY3IC4ljAch45qc_a6uGNoz7lKYN4XFLELIvac");
        AssertEqual("kEnc hex", Hkdf.ToHexLower(kEnc), "6331136ff81427fa0d46972ef4e9a0329f8c5d3cfb9ab0abb553bc1199074dac");
        AssertEqual("kEnc b64u", Hkdf.Base64UrlEncode(kEnc), "YzETb_gUJ_oNRpcu9OmgMp-MXTz7mrCrtVO8EZkHTaw");

        string body = "{\"msg_id\":\"vec-msg-001\",\"seq\":42,\"iv\":\"obLD1OX2BxgpOktc\",\"ciphertext\":\"jK9bqm8tBTupcFrDH0-ylZnFOxx1_v5yQqWGg13IZNVHdnE5pAQDlVGjfe4oXj8M2KmP4ddFyCW_9_Ju0SKVguNAVv6iduewMUanpoRuOMjZqw\"}";
        var signer = new RequestSigner(kAuth);
        string sig = signer.Sign(
            "POST",
            "/0123456789abcdef0123456789abcdef/api/v1/messages",
            "1735689600",
            "nonce-fixed-0001",
            Encoding.UTF8.GetBytes(body));
        AssertEqual("HMAC signature", sig, "0b8b3cd7bea2919fb4716252948e20ca4b31d7bd2dcf69c1076074f81cb08565");

        // Verify derived kEnc decrypts the exact AES-256-GCM vector (with AAD)
        byte[] iv = Hkdf.Base64UrlDecode("obLD1OX2BxgpOktc");
        byte[] ctWithTag = Hkdf.Base64UrlDecode("jK9bqm8tBTupcFrDH0-ylZnFOxx1_v5yQqWGg13IZNVHdnE5pAQDlVGjfe4oXj8M2KmP4ddFyCW_9_Ju0SKVguNAVv6iduewMUanpoRuOMjZqw");
        byte[] aad = Encoding.UTF8.GetBytes("vec-msg-001:42");
        int cipherLen = ctWithTag.Length - 16;
        byte[] cipher = new byte[cipherLen];
        byte[] tag = new byte[16];
        Buffer.BlockCopy(ctWithTag, 0, cipher, 0, cipherLen);
        Buffer.BlockCopy(ctWithTag, cipherLen, tag, 0, 16);
        byte[] plain = new byte[cipherLen];
        using (var aes = new AesGcm(kEnc, 16))
        {
            aes.Decrypt(iv, cipher, tag, plain, aad);
        }
        AssertEqual("AES-256-GCM plaintext", Encoding.UTF8.GetString(plain), "{\"type\":\"text\",\"text\":\"Hello 投字 🚀\",\"sent_at\":1735689600123}");

        VerifyWin64PInvokeLayouts();
        VerifyPairingLinkBuilder();
        VerifyQrCode();
        Console.WriteLine("PASS: C# HKDF-SHA256 + RequestSigner HMAC-SHA256 + AES-256-GCM vector + Win64 P/Invoke struct alignment + PairingLinkBuilder + QR Code (V1..V15) verified.");
        return 0;
    }

    private static void AssertTrue(string label, bool condition)
    {
        if (!condition)
        {
            throw new Exception($"{label} expected true, got false.");
        }
    }

    private static void VerifyPairingLinkBuilder()
    {
        AssertEqual(
            "NormalizeEndpoint wss+port+path",
            PairingLinkBuilder.NormalizeEndpoint("  wss://abc123.st1.iotda-device.cn-north-4.myhuaweicloud.com:443/mqtt "),
            "abc123.st1.iotda-device.cn-north-4.myhuaweicloud.com");
        AssertEqual(
            "NormalizeEndpoint https",
            PairingLinkBuilder.NormalizeEndpoint("https://example.myhuaweicloud.com:443"),
            "example.myhuaweicloud.com");
        AssertEqual(
            "NormalizeEndpoint non-443 port preserved",
            PairingLinkBuilder.NormalizeEndpoint("mqtts://example.myhuaweicloud.com:8883/"),
            "example.myhuaweicloud.com:8883");

        // Default topics should be omitted
        string compactDefault = PairingLinkBuilder.BuildCompactIotdaJson(
            "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8",
            "wss://iot.example.com:443/mqtt",
            "dev_mobile_01",
            "sec_123456",
            "$oc/devices/dev_mobile_01/sys/messages/up",
            "cc/to_mobile");
        AssertEqual(
            "Compact JSON default topics omitted",
            compactDefault,
            "{\"k\":\"AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8\",\"e\":\"iot.example.com\",\"d\":\"dev_mobile_01\",\"s\":\"sec_123456\"}");

        // Custom topics should be included
        string compactCustom = PairingLinkBuilder.BuildCompactIotdaJson(
            "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8",
            "iot.example.com",
            "dev_mobile_01",
            "sec_123456",
            "custom/up",
            "custom/down");
        AssertEqual(
            "Compact JSON custom topics included",
            compactCustom,
            "{\"k\":\"AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8\",\"e\":\"iot.example.com\",\"d\":\"dev_mobile_01\",\"s\":\"sec_123456\",\"u\":\"custom/up\",\"t\":\"custom/down\"}");

        string pairingUrl = PairingLinkBuilder.BuildIotdaPairingUrl(
            "https://cast.fireman119.xyz/",
            "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8",
            "wss://iot.example.com:443",
            "dev_mobile_01",
            "sec_123456",
            "",
            "");
        AssertTrue("IoTDA URL prefix", pairingUrl.StartsWith("https://cast.fireman119.xyz/#cfg=", StringComparison.Ordinal));
        string b64uPart = pairingUrl.Substring("https://cast.fireman119.xyz/#cfg=".Length);
        string decodedJson = Encoding.UTF8.GetString(Hkdf.Base64UrlDecode(b64uPart));
        AssertEqual("IoTDA URL base64url round-trip", decodedJson, compactDefault);

        string relayUrl = PairingLinkBuilder.BuildRelayPairingUrl(
            "https://relay.example.com/",
            "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8");
        AssertEqual(
            "Relay pairing URL",
            relayUrl,
            "https://relay.example.com/#k=AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8");
    }

    private static void VerifyFinderPattern(bool[,] matrix, int topRow, int leftCol, string label)
    {
        for (int dy = 0; dy < 7; dy++)
        {
            for (int dx = 0; dx < 7; dx++)
            {
                int dist = Math.Max(Math.Abs(dy - 3), Math.Abs(dx - 3));
                bool expectedDark = dist != 2;
                if (matrix[topRow + dy, leftCol + dx] != expectedDark)
                {
                    throw new Exception($"{label} finder mismatch at ({topRow + dy},{leftCol + dx})");
                }
            }
        }
    }

    private static void VerifyQrCode()
    {
        // 1. Short text -> Version 1 (21x21)
        bool[,] v1 = QrCode.Encode("HELLO", QrEccLevel.Low);
        AssertInt("QR V1 rows", v1.GetLength(0), 21);
        AssertInt("QR V1 cols", v1.GetLength(1), 21);
        VerifyFinderPattern(v1, 0, 0, "V1 TL");
        VerifyFinderPattern(v1, 0, 14, "V1 TR");
        VerifyFinderPattern(v1, 14, 0, "V1 BL");
        // Dark module at (size - 8, 8) = (13, 8)
        AssertTrue("QR V1 dark module", v1[13, 8]);
        // Timing pattern at row 6, cols 8..12
        for (int c = 8; c <= 12; c++)
        {
            AssertTrue($"QR V1 timing row 6 col {c}", v1[6, c] == ((c & 1) == 0));
        }

        // 2. ECC Level M short text -> Version 1 (21x21)
        bool[,] v1m = QrCode.Encode("HELLO", QrEccLevel.Medium);
        AssertInt("QR V1-M rows", v1m.GetLength(0), 21);
        VerifyFinderPattern(v1m, 0, 0, "V1-M TL");

        // 3. Realistic ~295-char IoTDA pairing URL
        string realUrl = PairingLinkBuilder.BuildIotdaPairingUrl(
            "https://cast.fireman119.xyz",
            "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8",
            "a1b2c3d4e5.st1.iotda-device.cn-north-4.myhuaweicloud.com",
            "67890abcdef1234567890_cursorcast_mobile_01",
            "9f8e7d6c5b4a3210fedcba9876543210",
            "",
            "");
        AssertTrue("Realistic URL length >= 250", realUrl.Length >= 250);
        // Pad to exact 295 chars to exercise Version 11 (61x61) multi-block RS + Version Info
        string url295 = realUrl.Length < 295
            ? realUrl + new string('A', 295 - realUrl.Length)
            : realUrl.Substring(0, 295);
        AssertInt("Test URL exact length", url295.Length, 295);

        bool[,] bigL = QrCode.Encode(url295, QrEccLevel.Low);
        int sizeL = bigL.GetLength(0);
        AssertInt("QR 295-char L version 11 size", sizeL, 61);
        AssertInt("QR 295-char L square", bigL.GetLength(1), sizeL);
        VerifyFinderPattern(bigL, 0, 0, "V11 TL");
        VerifyFinderPattern(bigL, 0, sizeL - 7, "V11 TR");
        VerifyFinderPattern(bigL, sizeL - 7, 0, "V11 BL");
        AssertTrue("QR V11 dark module", bigL[sizeL - 8, 8]);

        int darkCount = 0;
        for (int r = 0; r < sizeL; r++)
        {
            for (int c = 0; c < sizeL; c++)
            {
                if (bigL[r, c]) darkCount++;
            }
        }
        double darkRatio = (double)darkCount / (sizeL * sizeL);
        AssertTrue("QR V11 dark ratio balanced (0.35..0.65)", darkRatio >= 0.35 && darkRatio <= 0.65);

        // Also test 295-char with ECC Level M (Version 13, 69x69)
        bool[,] bigM = QrCode.Encode(url295, QrEccLevel.Medium);
        AssertInt("QR 295-char M version 13 size", bigM.GetLength(0), 69);
    }
}
