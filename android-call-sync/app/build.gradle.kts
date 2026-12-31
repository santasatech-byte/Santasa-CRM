plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.santasa.callsync"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.santasa.callsync"
        minSdk = 29
        targetSdk = 35
        versionCode = 14
        versionName = "1.6.6"
    }

    signingConfigs {
        create("release") {
            val ksPath = System.getenv("TECHPG_KEYSTORE_PATH") ?: "release.p12"
            val ksFile = file(ksPath)
            if (ksFile.exists()) {
                storeFile = ksFile
                storeType = "PKCS12"
                storePassword = System.getenv("TECHPG_KEYSTORE_PASS") ?: ""
                keyAlias = System.getenv("TECHPG_KEY_ALIAS") ?: ""
                keyPassword = System.getenv("TECHPG_KEY_PASS") ?: ""
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            val releaseSigning = signingConfigs.getByName("release")
            if (releaseSigning.storeFile != null) {
                signingConfig = releaseSigning
            }
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.work:work-runtime-ktx:2.10.0")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
}
