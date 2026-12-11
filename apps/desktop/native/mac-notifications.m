#define NAPI_VERSION 8
#include <node_api.h>

#import <Foundation/Foundation.h>
#import <Security/Security.h>
#import <UserNotifications/UserNotifications.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

typedef struct {
  napi_deferred deferred;
  bool centerAvailable;
  char codeSignature[32];
  char authorizationStatus[32];
  char alertStyle[32];
  char alertSetting[32];
  char notificationCenterSetting[32];
  char lockScreenSetting[32];
  char soundSetting[32];
  char scheduledDeliverySetting[32];
  int64_t deliveredCount;
  bool hasAppDisplayName;
  char appDisplayName[129];
  bool hasBundleIdentifier;
  char bundleIdentifier[257];
} MacNotificationDiagnosticsResult;

typedef struct {
  napi_deferred deferred;
  bool granted;
  char status[16];
} MacNotificationAuthResult;

static void copyBoundedCString(char *dest, size_t destSize, NSString *source) {
  if (destSize == 0) {
    return;
  }
  dest[0] = '\0';
  if (source == nil || source.length == 0) {
    return;
  }
  const char *utf8 = [source UTF8String];
  if (utf8 == NULL) {
    return;
  }
  strlcpy(dest, utf8, destSize);
}

static void copyLiteral(char *dest, size_t destSize, const char *literal) {
  if (destSize == 0) {
    return;
  }
  strlcpy(dest, literal, destSize);
}

static const char *mapAuthorizationStatus(UNAuthorizationStatus status) {
  switch (status) {
    case UNAuthorizationStatusNotDetermined:
      return "not-determined";
    case UNAuthorizationStatusDenied:
      return "denied";
    case UNAuthorizationStatusAuthorized:
      return "authorized";
    case UNAuthorizationStatusProvisional:
      return "provisional";
    default:
      return "unknown";
  }
}

static const char *mapAlertStyle(UNAlertStyle style) {
  switch (style) {
    case UNAlertStyleNone:
      return "none";
    case UNAlertStyleBanner:
      return "banner";
    case UNAlertStyleAlert:
      return "alert";
    default:
      return "unknown";
  }
}

static const char *mapSettingState(UNNotificationSetting setting) {
  switch (setting) {
    case UNNotificationSettingNotSupported:
      return "not-supported";
    case UNNotificationSettingDisabled:
      return "disabled";
    case UNNotificationSettingEnabled:
      return "enabled";
    default:
      return "unknown";
  }
}

static void readBundleAndSignatureMetadata(MacNotificationDiagnosticsResult *result) {
  NSBundle *bundle = [NSBundle mainBundle];
  NSString *bundleId = bundle.bundleIdentifier;
  if ([bundleId isKindOfClass:[NSString class]] && bundleId.length > 0) {
    copyBoundedCString(result->bundleIdentifier, sizeof(result->bundleIdentifier), bundleId);
    result->hasBundleIdentifier = result->bundleIdentifier[0] != '\0';
  }

  NSDictionary *infoDict = bundle.infoDictionary;
  id displayNameObj = infoDict[@"CFBundleDisplayName"];
  if (![displayNameObj isKindOfClass:[NSString class]] ||
      ((NSString *)displayNameObj).length == 0) {
    displayNameObj = infoDict[@"CFBundleName"];
  }
  if ([displayNameObj isKindOfClass:[NSString class]] && ((NSString *)displayNameObj).length > 0) {
    copyBoundedCString(result->appDisplayName, sizeof(result->appDisplayName),
                       (NSString *)displayNameObj);
    result->hasAppDisplayName = result->appDisplayName[0] != '\0';
  }

  copyLiteral(result->codeSignature, sizeof(result->codeSignature), "unknown");
  SecCodeRef selfCode = NULL;
  OSStatus copyStatus = SecCodeCopySelf(kSecCSDefaultFlags, &selfCode);
  if (copyStatus == errSecCSUnsigned) {
    copyLiteral(result->codeSignature, sizeof(result->codeSignature), "unsigned");
    return;
  }
  if (copyStatus != errSecSuccess || selfCode == NULL) {
    if (selfCode != NULL) {
      CFRelease(selfCode);
    }
    return;
  }

  OSStatus validStatus = SecCodeCheckValidity(selfCode, kSecCSDefaultFlags, NULL);
  if (validStatus != errSecSuccess) {
    copyLiteral(result->codeSignature, sizeof(result->codeSignature), "invalid");
    CFRelease(selfCode);
    return;
  }

  CFDictionaryRef signingInfo = NULL;
  OSStatus infoStatus = SecCodeCopySigningInformation(selfCode, kSecCSSigningInformation, &signingInfo);
  if (infoStatus == errSecSuccess && signingInfo != NULL) {
    CFNumberRef flagsRef = (CFNumberRef)CFDictionaryGetValue(signingInfo, kSecCodeInfoFlags);
    uint32_t flags = 0;
    bool hasFlags = false;
    if (flagsRef != NULL && CFGetTypeID(flagsRef) == CFNumberGetTypeID()) {
      int64_t rawFlags = 0;
      if (CFNumberGetValue(flagsRef, kCFNumberSInt64Type, &rawFlags)) {
        flags = (uint32_t)rawFlags;
        hasFlags = true;
      }
    }
    if (hasFlags && (flags & kSecCodeSignatureAdhoc) != 0) {
      copyLiteral(result->codeSignature, sizeof(result->codeSignature), "valid-adhoc");
    } else {
      CFStringRef teamIdRef =
          (CFStringRef)CFDictionaryGetValue(signingInfo, kSecCodeInfoTeamIdentifier);
      CFArrayRef certsRef =
          (CFArrayRef)CFDictionaryGetValue(signingInfo, kSecCodeInfoCertificates);
      bool hasTeamId =
          teamIdRef != NULL && CFGetTypeID(teamIdRef) == CFStringGetTypeID() &&
          CFStringGetLength(teamIdRef) > 0;
      bool hasCerts =
          certsRef != NULL && CFGetTypeID(certsRef) == CFArrayGetTypeID() &&
          CFArrayGetCount(certsRef) > 0;
      copyLiteral(result->codeSignature, sizeof(result->codeSignature),
                  (hasTeamId || hasCerts) ? "valid-signed" : "valid-adhoc");
    }
  } else {
    copyLiteral(result->codeSignature, sizeof(result->codeSignature), "valid-adhoc");
  }

  if (signingInfo != NULL) {
    CFRelease(signingInfo);
  }
  CFRelease(selfCode);
}

static void initDiagnosticsDefaults(MacNotificationDiagnosticsResult *result) {
  result->centerAvailable = false;
  copyLiteral(result->codeSignature, sizeof(result->codeSignature), "unknown");
  copyLiteral(result->authorizationStatus, sizeof(result->authorizationStatus), "unknown");
  copyLiteral(result->alertStyle, sizeof(result->alertStyle), "unknown");
  copyLiteral(result->alertSetting, sizeof(result->alertSetting), "unknown");
  copyLiteral(result->notificationCenterSetting, sizeof(result->notificationCenterSetting), "unknown");
  copyLiteral(result->lockScreenSetting, sizeof(result->lockScreenSetting), "unknown");
  copyLiteral(result->soundSetting, sizeof(result->soundSetting), "unknown");
  copyLiteral(result->scheduledDeliverySetting, sizeof(result->scheduledDeliverySetting), "unknown");
  result->deliveredCount = -1;
  result->hasAppDisplayName = false;
  result->appDisplayName[0] = '\0';
  result->hasBundleIdentifier = false;
  result->bundleIdentifier[0] = '\0';
}

static void setStringProp(napi_env env, napi_value obj, const char *key, const char *value) {
  napi_value jsVal = NULL;
  if (napi_create_string_utf8(env, value, NAPI_AUTO_LENGTH, &jsVal) == napi_ok && jsVal != NULL) {
    napi_set_named_property(env, obj, key, jsVal);
  }
}

static void setNullableStringProp(napi_env env,
                                  napi_value obj,
                                  const char *key,
                                  bool present,
                                  const char *value) {
  napi_value jsVal = NULL;
  if (present && value[0] != '\0') {
    napi_create_string_utf8(env, value, NAPI_AUTO_LENGTH, &jsVal);
  } else {
    napi_get_null(env, &jsVal);
  }
  if (jsVal != NULL) {
    napi_set_named_property(env, obj, key, jsVal);
  }
}

static void setBoolProp(napi_env env, napi_value obj, const char *key, bool value) {
  napi_value jsVal = NULL;
  if (napi_get_boolean(env, value, &jsVal) == napi_ok && jsVal != NULL) {
    napi_set_named_property(env, obj, key, jsVal);
  }
}

static napi_value buildDiagnosticsObject(napi_env env, const MacNotificationDiagnosticsResult *res) {
  napi_value obj = NULL;
  if (napi_create_object(env, &obj) != napi_ok || obj == NULL) {
    return NULL;
  }

  setBoolProp(env, obj, "centerAvailable", res->centerAvailable);
  setStringProp(env, obj, "codeSignature", res->codeSignature);
  setStringProp(env, obj, "authorizationStatus", res->authorizationStatus);
  setStringProp(env, obj, "alertStyle", res->alertStyle);
  setStringProp(env, obj, "alertSetting", res->alertSetting);
  setStringProp(env, obj, "notificationCenterSetting", res->notificationCenterSetting);
  setStringProp(env, obj, "lockScreenSetting", res->lockScreenSetting);
  setStringProp(env, obj, "soundSetting", res->soundSetting);
  setStringProp(env, obj, "scheduledDeliverySetting", res->scheduledDeliverySetting);

  napi_value deliveredVal = NULL;
  if (res->deliveredCount >= 0) {
    napi_create_int64(env, res->deliveredCount, &deliveredVal);
  } else {
    napi_get_null(env, &deliveredVal);
  }
  if (deliveredVal != NULL) {
    napi_set_named_property(env, obj, "deliveredCount", deliveredVal);
  }

  setNullableStringProp(env, obj, "appDisplayName", res->hasAppDisplayName, res->appDisplayName);
  setNullableStringProp(env, obj, "bundleIdentifier", res->hasBundleIdentifier,
                        res->bundleIdentifier);
  return obj;
}

static void resolveDiagnosticsOnJsThread(napi_env env, napi_value js_cb, void *context, void *data) {
  (void)js_cb;
  (void)context;
  MacNotificationDiagnosticsResult *res = (MacNotificationDiagnosticsResult *)data;
  if (res == NULL) {
    return;
  }
  if (env == NULL) {
    free(res);
    return;
  }

  napi_value payload = buildDiagnosticsObject(env, res);
  if (payload != NULL) {
    napi_resolve_deferred(env, res->deferred, payload);
  } else {
    napi_value undef = NULL;
    napi_get_undefined(env, &undef);
    napi_reject_deferred(env, res->deferred, undef);
  }
  free(res);
}

static void resolveAuthOnJsThread(napi_env env, napi_value js_cb, void *context, void *data) {
  (void)js_cb;
  (void)context;
  MacNotificationAuthResult *res = (MacNotificationAuthResult *)data;
  if (res == NULL) {
    return;
  }
  if (env == NULL) {
    free(res);
    return;
  }

  napi_value obj = NULL;
  if (napi_create_object(env, &obj) == napi_ok && obj != NULL) {
    setBoolProp(env, obj, "granted", res->granted);
    setStringProp(env, obj, "status", res->status);
    napi_resolve_deferred(env, res->deferred, obj);
  } else {
    napi_value undef = NULL;
    napi_get_undefined(env, &undef);
    napi_reject_deferred(env, res->deferred, undef);
  }
  free(res);
}

static bool hasValidAppBundleContext(const MacNotificationDiagnosticsResult *result) {
  if (!result->hasBundleIdentifier) {
    return false;
  }
  NSURL *bundleURL = [NSBundle mainBundle].bundleURL;
  NSString *bundlePath = bundleURL.path;
  if (bundlePath == nil || ![bundlePath hasSuffix:@".app"]) {
    return false;
  }
  id packageType = [NSBundle mainBundle].infoDictionary[@"CFBundlePackageType"];
  if (![packageType isKindOfClass:[NSString class]] ||
      ![(NSString *)packageType isEqualToString:@"APPL"]) {
    return false;
  }
  return true;
}

static napi_value getDiagnostics(napi_env env, napi_callback_info info) {
  (void)info;
  napi_value promise = NULL;
  napi_deferred deferred = NULL;
  if (napi_create_promise(env, &deferred, &promise) != napi_ok) {
    return NULL;
  }

  MacNotificationDiagnosticsResult *res =
      (MacNotificationDiagnosticsResult *)calloc(1, sizeof(MacNotificationDiagnosticsResult));
  if (res == NULL) {
    napi_value undef = NULL;
    napi_get_undefined(env, &undef);
    napi_reject_deferred(env, deferred, undef);
    return promise;
  }

  initDiagnosticsDefaults(res);
  res->deferred = deferred;

  @autoreleasepool {
    readBundleAndSignatureMetadata(res);

    // +[UNUserNotificationCenter currentNotificationCenter] aborts inside libdispatch's
    // dispatch_once if bundleProxyForCurrentProcess is nil (no catchable ObjC unwind).
    // Only touch UNUserNotificationCenter when running from a valid .app bundle.
    if (!hasValidAppBundleContext(res)) {
      napi_value payload = buildDiagnosticsObject(env, res);
      free(res);
      if (payload != NULL) {
        napi_resolve_deferred(env, deferred, payload);
      } else {
        napi_value undef = NULL;
        napi_get_undefined(env, &undef);
        napi_reject_deferred(env, deferred, undef);
      }
      return promise;
    }

    napi_threadsafe_function tsfn = NULL;
    bool tsfnHandedOff = false;

    @try {
      UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
      if (center == nil) {
        napi_value payload = buildDiagnosticsObject(env, res);
        free(res);
        if (payload != NULL) {
          napi_resolve_deferred(env, deferred, payload);
        } else {
          napi_value undef = NULL;
          napi_get_undefined(env, &undef);
          napi_reject_deferred(env, deferred, undef);
        }
        return promise;
      }

      napi_value resourceName = NULL;
      napi_create_string_utf8(env, "cafe-mac-notification-diagnostics", NAPI_AUTO_LENGTH,
                              &resourceName);
      if (napi_create_threadsafe_function(env, NULL, NULL, resourceName, 1, 1, NULL, NULL, NULL,
                                          resolveDiagnosticsOnJsThread, &tsfn) != napi_ok ||
          tsfn == NULL) {
        free(res);
        napi_value undef = NULL;
        napi_get_undefined(env, &undef);
        napi_reject_deferred(env, deferred, undef);
        return promise;
      }

      res->centerAvailable = true;
      dispatch_group_t group = dispatch_group_create();

      dispatch_group_enter(group);
      [center getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
        @autoreleasepool {
          if (settings != nil) {
            copyLiteral(res->authorizationStatus, sizeof(res->authorizationStatus),
                        mapAuthorizationStatus(settings.authorizationStatus));
            copyLiteral(res->alertStyle, sizeof(res->alertStyle),
                        mapAlertStyle(settings.alertStyle));
            copyLiteral(res->alertSetting, sizeof(res->alertSetting),
                        mapSettingState(settings.alertSetting));
            copyLiteral(res->notificationCenterSetting, sizeof(res->notificationCenterSetting),
                        mapSettingState(settings.notificationCenterSetting));
            copyLiteral(res->lockScreenSetting, sizeof(res->lockScreenSetting),
                        mapSettingState(settings.lockScreenSetting));
            copyLiteral(res->soundSetting, sizeof(res->soundSetting),
                        mapSettingState(settings.soundSetting));
            copyLiteral(res->scheduledDeliverySetting, sizeof(res->scheduledDeliverySetting),
                        mapSettingState(settings.scheduledDeliverySetting));
          }
          dispatch_group_leave(group);
        }
      }];

      dispatch_group_enter(group);
      [center
          getDeliveredNotificationsWithCompletionHandler:^(NSArray<UNNotification *> *notifications) {
            @autoreleasepool {
              if (notifications != nil) {
                res->deliveredCount = (int64_t)notifications.count;
              }
              dispatch_group_leave(group);
            }
          }];

      dispatch_group_notify(group, dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
        if (napi_call_threadsafe_function(tsfn, res, napi_tsfn_blocking) != napi_ok) {
          free(res);
        }
        napi_release_threadsafe_function(tsfn, napi_tsfn_release);
      });
      tsfnHandedOff = true;

      return promise;
    } @catch (NSException *exception) {
      (void)exception;
      if (tsfn != NULL && !tsfnHandedOff) {
        napi_release_threadsafe_function(tsfn, napi_tsfn_abort);
      }
      res->centerAvailable = false;
      napi_value payload = buildDiagnosticsObject(env, res);
      if (!tsfnHandedOff) {
        free(res);
      }
      if (payload != NULL) {
        napi_resolve_deferred(env, deferred, payload);
      } else {
        napi_value undef = NULL;
        napi_get_undefined(env, &undef);
        napi_reject_deferred(env, deferred, undef);
      }
      return promise;
    }
  }
}

static napi_value buildAuthFallbackObject(napi_env env) {
  napi_value obj = NULL;
  if (napi_create_object(env, &obj) != napi_ok || obj == NULL) {
    return NULL;
  }
  setBoolProp(env, obj, "granted", false);
  setStringProp(env, obj, "status", "error");
  return obj;
}

static napi_value requestAuthorization(napi_env env, napi_callback_info info) {
  (void)info;
  napi_value promise = NULL;
  napi_deferred deferred = NULL;
  if (napi_create_promise(env, &deferred, &promise) != napi_ok) {
    return NULL;
  }

  @autoreleasepool {
    MacNotificationDiagnosticsResult meta;
    initDiagnosticsDefaults(&meta);
    readBundleAndSignatureMetadata(&meta);
    if (!hasValidAppBundleContext(&meta)) {
      napi_value fallback = buildAuthFallbackObject(env);
      if (fallback != NULL) {
        napi_resolve_deferred(env, deferred, fallback);
      } else {
        napi_value undef = NULL;
        napi_get_undefined(env, &undef);
        napi_reject_deferred(env, deferred, undef);
      }
      return promise;
    }

    MacNotificationAuthResult *res = NULL;
    napi_threadsafe_function tsfn = NULL;
    bool tsfnHandedOff = false;

    @try {
      UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
      if (center == nil) {
        napi_value fallback = buildAuthFallbackObject(env);
        if (fallback != NULL) {
          napi_resolve_deferred(env, deferred, fallback);
        } else {
          napi_value undef = NULL;
          napi_get_undefined(env, &undef);
          napi_reject_deferred(env, deferred, undef);
        }
        return promise;
      }

      res = (MacNotificationAuthResult *)calloc(1, sizeof(MacNotificationAuthResult));
      if (res == NULL) {
        napi_value undef = NULL;
        napi_get_undefined(env, &undef);
        napi_reject_deferred(env, deferred, undef);
        return promise;
      }
      res->deferred = deferred;
      res->granted = false;
      copyLiteral(res->status, sizeof(res->status), "error");

      napi_value resourceName = NULL;
      napi_create_string_utf8(env, "cafe-mac-notification-auth", NAPI_AUTO_LENGTH, &resourceName);
      if (napi_create_threadsafe_function(env, NULL, NULL, resourceName, 1, 1, NULL, NULL, NULL,
                                          resolveAuthOnJsThread, &tsfn) != napi_ok ||
          tsfn == NULL) {
        free(res);
        res = NULL;
        napi_value undef = NULL;
        napi_get_undefined(env, &undef);
        napi_reject_deferred(env, deferred, undef);
        return promise;
      }

      UNAuthorizationOptions options =
          UNAuthorizationOptionAlert | UNAuthorizationOptionSound | UNAuthorizationOptionBadge;
      [center requestAuthorizationWithOptions:options
                            completionHandler:^(BOOL granted, NSError * _Nullable error) {
                              @autoreleasepool {
                                // Never expose raw NSError strings; report only finite status.
                                if (error != nil && !granted) {
                                  res->granted = false;
                                  copyLiteral(res->status, sizeof(res->status), "error");
                                } else if (granted) {
                                  res->granted = true;
                                  copyLiteral(res->status, sizeof(res->status), "granted");
                                } else {
                                  res->granted = false;
                                  copyLiteral(res->status, sizeof(res->status), "denied");
                                }
                                if (napi_call_threadsafe_function(tsfn, res, napi_tsfn_blocking) !=
                                    napi_ok) {
                                  free(res);
                                }
                                napi_release_threadsafe_function(tsfn, napi_tsfn_release);
                              }
                            }];
      tsfnHandedOff = true;

      return promise;
    } @catch (NSException *exception) {
      (void)exception;
      if (tsfn != NULL && !tsfnHandedOff) {
        napi_release_threadsafe_function(tsfn, napi_tsfn_abort);
      }
      if (!tsfnHandedOff && res != NULL) {
        free(res);
      }
      napi_value fallback = buildAuthFallbackObject(env);
      if (fallback != NULL) {
        napi_resolve_deferred(env, deferred, fallback);
      } else {
        napi_value undef = NULL;
        napi_get_undefined(env, &undef);
        napi_reject_deferred(env, deferred, undef);
      }
      return promise;
    }
  }
}

NAPI_MODULE_INIT() {
  napi_value getDiagFn = NULL;
  if (napi_create_function(env, "getDiagnostics", NAPI_AUTO_LENGTH, getDiagnostics, NULL,
                           &getDiagFn) == napi_ok &&
      getDiagFn != NULL) {
    napi_set_named_property(env, exports, "getDiagnostics", getDiagFn);
  }

  napi_value reqAuthFn = NULL;
  if (napi_create_function(env, "requestAuthorization", NAPI_AUTO_LENGTH, requestAuthorization,
                           NULL, &reqAuthFn) == napi_ok &&
      reqAuthFn != NULL) {
    napi_set_named_property(env, exports, "requestAuthorization", reqAuthFn);
  }

  return exports;
}
