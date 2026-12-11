import org.gradle.api.GradleException
import org.gradle.api.tasks.Sync
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// Apply Google Services only when google-services.json is present so
// open-source / CI builds without Firebase credentials still compile cleanly.
if (file("google-services.json").isFile) {
    apply(plugin = "com.google.gms.google-services")
}

val syncWebAssets by tasks.registering(Sync::class) {
    val webDistDir = rootProject.layout.projectDirectory.dir("../web/dist")
    doFirst {
        if (!webDistDir.file("index.html").asFile.isFile) {
            throw GradleException(
                "Missing apps/web/dist/index.html. Run `corepack yarn workspace @cafecode/web build` first.",
            )
        }
    }
    from(webDistDir) {
        exclude("**/*.br", "**/*.gz", "**/*.map", "mockServiceWorker.js")
    }
    into(layout.projectDirectory.dir("src/main/assets/web"))
}

android {
    namespace = "com.cafeai.cafecode"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.cafeai.cafecode"
        minSdk = 28
        targetSdk = 36
        versionCode = 1
        versionName = "0.2.5-pilot"
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    buildTypes {
        debug {
            applicationIdSuffix = ".debug"
            resValue("string", "app_name", "Cafe Code (Debug)")
        }
        release {
            isMinifyEnabled = false
            resValue("string", "app_name", "Cafe Code")
        }
    }

    buildFeatures {
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    androidResources {
        // Keep pre-compressed or font assets readable without re-compression surprises.
        noCompress += listOf("woff2", "wasm")
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
    }
}

tasks.named("preBuild").configure {
    dependsOn(syncWebAssets)
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.appcompat:appcompat:1.7.1")
    implementation("androidx.activity:activity-ktx:1.11.0")
    implementation("androidx.webkit:webkit:1.12.0")

    implementation("androidx.camera:camera-core:1.6.0")
    implementation("androidx.camera:camera-camera2:1.6.0")
    implementation("androidx.camera:camera-lifecycle:1.6.0")
    implementation("androidx.camera:camera-view:1.6.0")
    implementation("com.google.guava:guava:33.3.1-android")
    implementation("com.google.mlkit:barcode-scanning:17.3.0")

    implementation(platform("com.google.firebase:firebase-bom:33.12.0"))
    implementation("com.google.firebase:firebase-messaging")

    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20240303")

    androidTestImplementation("androidx.test.ext:junit:1.2.1")
    androidTestImplementation("androidx.test:runner:1.6.2")
}
