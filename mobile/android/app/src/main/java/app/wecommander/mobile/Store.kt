package app.wecommander.mobile

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * The server address and the center token. The token is encrypted with a key
 * that never leaves the phone's Android Keystore, and backups exclude it.
 */
class Store(context: Context) {
    private val prefs = context.getSharedPreferences("wecommander", Context.MODE_PRIVATE)

    var server: String
        get() = prefs.getString("server", null) ?: Api.DEFAULT_SERVER
        set(value) = prefs.edit().putString("server", value.trim().trimEnd('/')).apply()

    var token: String?
        get() = prefs.getString("token", null)?.let { runCatching { decrypt(it) }.getOrNull() }
        set(value) {
            if (value == null) prefs.edit().remove("token").apply()
            else prefs.edit().putString("token", encrypt(value)).apply()
        }

    /** The FCM token last sent to the server, so it is sent again only when it changes. */
    var pushToken: String?
        get() = prefs.getString("pushToken", null)
        set(value) = prefs.edit().putString("pushToken", value).apply()

    /** Approving asks for the fingerprint, face or screen lock (on by default). */
    var confirmWithBiometrics: Boolean
        get() = prefs.getBoolean("confirmWithBiometrics", true)
        set(value) = prefs.edit().putBoolean("confirmWithBiometrics", value).apply()

    /** The İzleme filter chip last chosen (a FleetFilter name). */
    var fleetFilter: String?
        get() = prefs.getString("fleetFilter", null)
        set(value) = prefs.edit().putString("fleetFilter", value).apply()

    /** The pending sign-in, so it survives the trip to the browser. */
    var link: Pair<String, String>?
        get() {
            val id = prefs.getString("linkId", null) ?: return null
            val secret = prefs.getString("linkSecret", null) ?: return null
            return id to secret
        }
        set(value) {
            prefs.edit().apply {
                if (value == null) remove("linkId").remove("linkSecret")
                else putString("linkId", value.first).putString("linkSecret", value.second)
            }.apply()
        }

    fun api(): Api? = token?.let { Api(server, it) }

    private fun key(): SecretKey {
        val keyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (keyStore.getEntry(ALIAS, null) as? KeyStore.SecretKeyEntry)?.let { return it.secretKey }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        generator.init(
            KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build(),
        )
        return generator.generateKey()
    }

    private fun encrypt(plain: String): String {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key())
        val sealed = cipher.iv + cipher.doFinal(plain.toByteArray())
        return Base64.encodeToString(sealed, Base64.NO_WRAP)
    }

    private fun decrypt(stored: String): String {
        val sealed = Base64.decode(stored, Base64.NO_WRAP)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, sealed, 0, 12))
        return String(cipher.doFinal(sealed, 12, sealed.size - 12))
    }

    private companion object {
        const val ALIAS = "wecommander-center-token"
    }
}
