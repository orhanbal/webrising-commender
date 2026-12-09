import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.plugin.compose")
}

// Push (Firebase Cloud Messaging only): the public client settings of the
// Firebase project, from firebase.properties or the environment. Without
// them the app works and refreshes approvals while it is open.
val firebase = Properties().apply {
    val file = rootProject.file("firebase.properties")
    if (file.exists()) file.inputStream().use { load(it) }
}
fun setting(name: String): String =
    (firebase.getProperty(name) ?: System.getenv("WECOMMANDER_" + name.uppercase()) ?: "")
        .replace("\"", "")

android {
    namespace = "app.wecommander.mobile"
    compileSdk {
        version = release(37) { minorApiLevel = 1 }
    }

    defaultConfig {
        applicationId = "app.wecommander.mobile"
        minSdk = 28
        targetSdk = 36
        versionCode = (System.getenv("WECOMMANDER_VERSION_CODE") ?: "1").toInt()
        versionName = System.getenv("WECOMMANDER_VERSION_NAME") ?: "0.1.0"
        buildConfigField("String", "FIREBASE_APP_ID", "\"${setting("appId")}\"")
        buildConfigField("String", "FIREBASE_API_KEY", "\"${setting("apiKey")}\"")
        buildConfigField("String", "FIREBASE_PROJECT_ID", "\"${setting("projectId")}\"")
        buildConfigField("String", "FIREBASE_SENDER_ID", "\"${setting("senderId")}\"")
    }

    signingConfigs {
        // A stable key outside the repository (CI secret), so updates install over each other.
        val store = System.getenv("WECOMMANDER_KEYSTORE")
        if (store != null && file(store).exists()) {
            create("release") {
                storeFile = file(store)
                storePassword = System.getenv("WECOMMANDER_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("WECOMMANDER_KEY_ALIAS") ?: "wecommander"
                keyPassword = System.getenv("WECOMMANDER_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            signingConfig = signingConfigs.findByName("release") ?: signingConfigs.getByName("debug")
        }
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    testOptions {
        unitTests.isReturnDefaultValues = true
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
    }
}

dependencies {
    val composeBom = platform("androidx.compose:compose-bom:2026.11.01")
    implementation(composeBom)
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-tooling-preview")
    implementation("androidx.compose.material:material-icons-extended")
    implementation("androidx.activity:activity-compose:1.13.0")
    implementation("androidx.core:core-ktx:1.19.1")
    implementation("androidx.lifecycle:lifecycle-viewmodel-compose:2.11.1")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.11.1")
    implementation("androidx.biometric:biometric:1.4.0")
    implementation("androidx.browser:browser:1.10.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.11.0")
    implementation("com.google.firebase:firebase-messaging:26.0.2")
    debugImplementation("androidx.compose.ui:ui-tooling")
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20250517")
}
