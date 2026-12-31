import java.io.FileInputStream
import java.util.Properties
import java.util.zip.ZipFile

plugins {
    id("com.android.application")
    id("dev.flutter.flutter-gradle-plugin")
    id("com.google.gms.google-services") apply false
    id("com.google.firebase.crashlytics") apply false
}

val googleServicesFile = layout.projectDirectory.file("google-services.json")
val isolatedIntegration = providers.gradleProperty("canopyIntegrationTest").orNull == "true"
check(!isolatedIntegration || gradle.startParameter.taskNames.none {
    it.contains("release", ignoreCase = true) || it.contains("profile", ignoreCase = true)
}) {
    "The isolated integration package is debug-only."
}
if (googleServicesFile.asFile.exists() && !isolatedIntegration) {
    apply(plugin = "com.google.gms.google-services")
    apply(plugin = "com.google.firebase.crashlytics")
}

val brandProperties = Properties().apply {
    val file = rootProject.file("brand.properties")
    if (file.exists()) {
        FileInputStream(file).use { load(it) }
    }
}
val oauthCallbackScheme: String =
    brandProperties.getProperty("oauthCallbackScheme") ?: "canopy"

val keystoreProperties = Properties().apply {
    val file = rootProject.file("key.properties")
    if (file.exists()) {
        FileInputStream(file).use { load(it) }
    }
}
val hasReleaseKeystore = keystoreProperties.getProperty("storeFile") != null

android {
    namespace = "com.unstoppabledomains.canopy"
    compileSdk = flutter.compileSdkVersion
    ndkVersion = flutter.ndkVersion

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    defaultConfig {
        applicationId = "com.example.unstoppablecode"
        minSdk = flutter.minSdkVersion
        targetSdk = flutter.targetSdkVersion
        versionCode = flutter.versionCode
        versionName = flutter.versionName
        manifestPlaceholders["oauthCallbackScheme"] = oauthCallbackScheme
    }

    signingConfigs {
        val storeFilePath = keystoreProperties.getProperty("storeFile")
        if (storeFilePath != null) {
            create("release") {
                storeFile = file(storeFilePath)
                storePassword = keystoreProperties.getProperty("storePassword")
                keyAlias = keystoreProperties.getProperty("keyAlias")
                keyPassword = keystoreProperties.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        debug {
            if (isolatedIntegration) {
                applicationIdSuffix = ".integrationtest"
            }
        }
        release {
            signingConfig =
                signingConfigs.getByName(if (hasReleaseKeystore) "release" else "debug")
        }
    }
}

abstract class RustlsVersion : ValueSource<String, RustlsVersion.Params> {
    interface Params : ValueSourceParameters {
        val lockFile: RegularFileProperty
    }

    override fun obtain(): String {
        val lines = parameters.lockFile.get().asFile.readLines()
        val name = lines.indexOfFirst { it.trim() == "name = \"rustls-platform-verifier-android\"" }
        return lines.drop(name + 1)
            .firstOrNull { name >= 0 && it.trimStart().startsWith("version = ") }
            ?.substringAfter('"')
            ?.substringBefore('"')
            ?: error("rustls-platform-verifier-android not found in Cargo.lock")
    }
}

val rustlsPlatformVerifierVersion = providers.of(RustlsVersion::class.java) {
    parameters.lockFile.set(
        layout.projectDirectory.file("../../../../packages/mobile-core/Cargo.lock"),
    )
}

configurations.configureEach {
    resolutionStrategy.eachDependency {
        if (requested.group == "org.rustls" && requested.name == "rustls-platform-verifier") {
            useVersion(rustlsPlatformVerifierVersion.get())
            because("must equal the rustls-platform-verifier-android crate version")
        }
    }
}

abstract class NetworkSecurityConfig : DefaultTask() {
    @get:InputFiles
    abstract val verifierAar: ConfigurableFileCollection

    @get:Input
    abstract val cleartextDomains: ListProperty<String>

    @get:OutputDirectory
    abstract val outputDirectory: DirectoryProperty

    @TaskAction
    fun write() {
        val path = "res/xml/network_security_config.xml"
        val library = ZipFile(verifierAar.singleFile).use { aar ->
            val entry = aar.getEntry(path) ?: error("$path not found in ${verifierAar.singleFile.name}")
            aar.getInputStream(entry).bufferedReader().readText()
        }
        val end = "</domain-config>"
        check(library.split(end).size == 2 && library.contains("<domain-config cleartextTrafficPermitted=\"true\">")) {
            "rustls-platform-verifier changed $path; update how the app adds its own domains."
        }
        val added = cleartextDomains.get().joinToString("") {
            "  <domain includeSubdomains=\"true\">$it</domain>\n"
        }
        val file = outputDirectory.file("xml/network_security_config.xml").get().asFile
        file.parentFile.mkdirs()
        file.writeText(library.replace(end, "$added  $end"))
    }
}

val rustlsVerifierAar: Configuration by configurations.creating {
    isCanBeConsumed = false
    isTransitive = false
}

val networkSecurityConfig = tasks.register<NetworkSecurityConfig>("networkSecurityConfig") {
    verifierAar.from(rustlsVerifierAar)
    cleartextDomains.set(listOf("localhost", "127.0.0.1", "lencr.org"))
}

dependencies {
    rustlsVerifierAar("org.rustls:rustls-platform-verifier@aar")
    implementation("org.rustls:rustls-platform-verifier")
    implementation("androidx.browser:browser:1.9.0")
    implementation("androidx.core:core:1.16.0")
    implementation("androidx.webkit:webkit:1.14.0")
}

kotlin {
    compilerOptions {
        jvmTarget = org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17
    }
}

androidComponents {
    beforeVariants(selector().all()) { variant ->
        if (isolatedIntegration && variant.buildType != "debug") {
            variant.enable = false
        }
    }
    onVariants { variant ->
        variant.sources.res?.addGeneratedSourceDirectory(
            networkSecurityConfig,
            NetworkSecurityConfig::outputDirectory,
        )
    }
}

flutter {
    source = "../.."
}
