#import <Cocoa/Cocoa.h>
#import <LocalAuthentication/LocalAuthentication.h>
#import <objc/runtime.h>
#include <string.h>

typedef void (*HTTouchBarActionCallback)(const char *action_utf8);

static const void *kHTTouchBarControllerKey = &kHTTouchBarControllerKey;

// ---------------------------------------------------------------------------
// Native macOS Touch ID (LAContext.evaluatePolicy)
// ---------------------------------------------------------------------------

int ht_biometric_is_available(void) {
    @autoreleasepool {
        LAContext *ctx = [[LAContext alloc] init];
        NSError *err = nil;
        BOOL canEval = [ctx canEvaluatePolicy:LAPolicyDeviceOwnerAuthenticationWithBiometrics error:&err];
        return canEval ? 1 : 0;
    }
}

int ht_biometric_evaluate(const char *reason_utf8, char *err_buf, size_t err_buf_len) {
    @autoreleasepool {
        LAContext *ctx = [[LAContext alloc] init];
        NSError *checkErr = nil;
        if (![ctx canEvaluatePolicy:LAPolicyDeviceOwnerAuthenticationWithBiometrics error:&checkErr]) {
            if (err_buf && err_buf_len > 0) {
                const char *msg = checkErr
                    ? [[checkErr localizedDescription] UTF8String]
                    : "Touch ID недоступен на этом Mac";
                snprintf(err_buf, err_buf_len, "%s", msg ? msg : "Touch ID unavailable");
            }
            return 0;
        }

        NSString *reason = reason_utf8
            ? [NSString stringWithUTF8String:reason_utf8]
            : @"Подтвердите личность с помощью Touch ID";

        dispatch_semaphore_t sem = dispatch_semaphore_create(0);
        __block BOOL authOk = NO;
        __block NSString *authErrMsg = nil;

        [ctx evaluatePolicy:LAPolicyDeviceOwnerAuthenticationWithBiometrics
            localizedReason:reason
                      reply:^(BOOL success, NSError * _Nullable error) {
            authOk = success;
            if (!success && error) {
                authErrMsg = [error localizedDescription];
            }
            dispatch_semaphore_signal(sem);
        }];

        dispatch_semaphore_wait(sem, DISPATCH_TIME_FOREVER);

        if (!authOk && err_buf && err_buf_len > 0) {
            const char *msg = authErrMsg ? [authErrMsg UTF8String] : "Отменено пользователем";
            snprintf(err_buf, err_buf_len, "%s", msg ? msg : "Authentication cancelled");
        }
        return authOk ? 1 : 0;
    }
}

// ---------------------------------------------------------------------------
// Native macOS NSTouchBar Controller
// ---------------------------------------------------------------------------

static NSTouchBarItemIdentifier const kItemLocked    = @"com.huseynovlar.tb.locked";
static NSTouchBarItemIdentifier const kItemEquity    = @"com.huseynovlar.tb.equity";
static NSTouchBarItemIdentifier const kItemWss       = @"com.huseynovlar.tb.wss";
static NSTouchBarItemIdentifier const kItemDashboard = @"com.huseynovlar.tb.nav.dashboard";
static NSTouchBarItemIdentifier const kItemMarkets   = @"com.huseynovlar.tb.nav.markets";
static NSTouchBarItemIdentifier const kItemBmap      = @"com.huseynovlar.tb.nav.bmap";
static NSTouchBarItemIdentifier const kItemConsole   = @"com.huseynovlar.tb.nav.console";
static NSTouchBarItemIdentifier const kItemSearch    = @"com.huseynovlar.tb.cmdk";

@interface HTTouchBarController : NSObject <NSTouchBarDelegate>
@property (nonatomic, assign) BOOL isAuthenticated;
@property (nonatomic, copy) NSString *equityText;
@property (nonatomic, copy) NSString *wssText;
@property (nonatomic, assign) HTTouchBarActionCallback actionCallback;
@property (nonatomic, strong) NSTextField *equityLabel;
@property (nonatomic, strong) NSTextField *wssLabel;
@property (nonatomic, strong) NSTouchBar *touchBar;
@end

@implementation HTTouchBarController

- (instancetype)init {
    self = [super init];
    if (self) {
        _isAuthenticated = NO;
        _equityText = @"Huseynovlar Terminal";
        _wssText = @"WSS";
    }
    return self;
}

- (void)rebuildTouchBarForWindow:(NSWindow *)window {
    NSTouchBar *bar = [[NSTouchBar alloc] init];
    bar.delegate = self;
    if (self.isAuthenticated) {
        bar.defaultItemIdentifiers = @[
            kItemEquity,
            kItemWss,
            kItemDashboard,
            kItemMarkets,
            kItemBmap,
            kItemConsole,
            kItemSearch,
        ];
    } else {
        bar.defaultItemIdentifiers = @[ kItemLocked ];
    }
    self.touchBar = bar;
    if ([window respondsToSelector:@selector(setTouchBar:)]) {
        window.touchBar = bar;
    }
}

- (void)onNavDashboard:(id)sender {
    (void)sender;
    if (self.actionCallback) self.actionCallback("nav:/dashboard");
}

- (void)onNavMarkets:(id)sender {
    (void)sender;
    if (self.actionCallback) self.actionCallback("nav:/markets");
}

- (void)onNavBmap:(id)sender {
    (void)sender;
    if (self.actionCallback) self.actionCallback("nav:/bmap");
}

- (void)onNavConsole:(id)sender {
    (void)sender;
    if (self.actionCallback) self.actionCallback("nav:/console");
}

- (void)onSearch:(id)sender {
    (void)sender;
    if (self.actionCallback) self.actionCallback("command_bar");
}

- (nullable NSTouchBarItem *)touchBar:(NSTouchBar *)touchBar
                makeItemForIdentifier:(NSTouchBarItemIdentifier)identifier {
    (void)touchBar;

    if ([identifier isEqualToString:kItemLocked]) {
        NSCustomTouchBarItem *item = [[NSCustomTouchBarItem alloc] initWithIdentifier:identifier];
        NSTextField *label = [NSTextField labelWithString:@"Huseynovlar Terminal — Требуется вход"];
        label.font = [NSFont systemFontOfSize:13 weight:NSFontWeightMedium];
        label.textColor = [NSColor secondaryLabelColor];
        item.view = label;
        return item;
    }

    if ([identifier isEqualToString:kItemEquity]) {
        NSCustomTouchBarItem *item = [[NSCustomTouchBarItem alloc] initWithIdentifier:identifier];
        NSTextField *label = [NSTextField labelWithString:self.equityText ?: @""];
        label.font = [NSFont monospacedDigitSystemFontOfSize:12 weight:NSFontWeightSemibold];
        label.textColor = [NSColor labelColor];
        self.equityLabel = label;
        item.view = label;
        return item;
    }

    if ([identifier isEqualToString:kItemWss]) {
        NSCustomTouchBarItem *item = [[NSCustomTouchBarItem alloc] initWithIdentifier:identifier];
        NSTextField *label = [NSTextField labelWithString:self.wssText ?: @"WSS"];
        label.font = [NSFont monospacedSystemFontOfSize:11 weight:NSFontWeightMedium];
        label.textColor = [self.wssText containsString:@"ON"]
            ? [NSColor systemGreenColor]
            : [NSColor systemOrangeColor];
        self.wssLabel = label;
        item.view = label;
        return item;
    }

    if ([identifier isEqualToString:kItemDashboard]) {
        NSCustomTouchBarItem *item = [[NSCustomTouchBarItem alloc] initWithIdentifier:identifier];
        item.view = [NSButton buttonWithTitle:@"Дашборд" target:self action:@selector(onNavDashboard:)];
        return item;
    }

    if ([identifier isEqualToString:kItemMarkets]) {
        NSCustomTouchBarItem *item = [[NSCustomTouchBarItem alloc] initWithIdentifier:identifier];
        item.view = [NSButton buttonWithTitle:@"Рынок" target:self action:@selector(onNavMarkets:)];
        return item;
    }

    if ([identifier isEqualToString:kItemBmap]) {
        NSCustomTouchBarItem *item = [[NSCustomTouchBarItem alloc] initWithIdentifier:identifier];
        item.view = [NSButton buttonWithTitle:@"BMAP" target:self action:@selector(onNavBmap:)];
        return item;
    }

    if ([identifier isEqualToString:kItemConsole]) {
        NSCustomTouchBarItem *item = [[NSCustomTouchBarItem alloc] initWithIdentifier:identifier];
        item.view = [NSButton buttonWithTitle:@"Консоль" target:self action:@selector(onNavConsole:)];
        return item;
    }

    if ([identifier isEqualToString:kItemSearch]) {
        NSCustomTouchBarItem *item = [[NSCustomTouchBarItem alloc] initWithIdentifier:identifier];
        item.view = [NSButton buttonWithTitle:@"Поиск (⌘K)" target:self action:@selector(onSearch:)];
        return item;
    }

    return nil;
}

@end

void ht_touchbar_update(
    void *ns_window_ptr,
    int is_authenticated,
    const char *equity_utf8,
    const char *wss_utf8,
    HTTouchBarActionCallback action_cb
) {
    if (!ns_window_ptr) return;

    NSString *equityStr = equity_utf8 ? [NSString stringWithUTF8String:equity_utf8] : @"";
    NSString *wssStr = wss_utf8 ? [NSString stringWithUTF8String:wss_utf8] : @"WSS";
    BOOL authFlag = is_authenticated ? YES : NO;

    dispatch_async(dispatch_get_main_queue(), ^{
        @autoreleasepool {
            NSWindow *window = (__bridge NSWindow *)ns_window_ptr;
            if (!window) return;

            HTTouchBarController *ctrl = objc_getAssociatedObject(window, kHTTouchBarControllerKey);
            BOOL needsRebuild = NO;
            if (!ctrl) {
                ctrl = [[HTTouchBarController alloc] init];
                objc_setAssociatedObject(window, kHTTouchBarControllerKey, ctrl, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
                needsRebuild = YES;
            }

            if (ctrl.isAuthenticated != authFlag) {
                ctrl.isAuthenticated = authFlag;
                needsRebuild = YES;
            }

            ctrl.equityText = equityStr;
            ctrl.wssText = wssStr;
            ctrl.actionCallback = action_cb;

            if (needsRebuild || !ctrl.touchBar) {
                [ctrl rebuildTouchBarForWindow:window];
            } else if (authFlag) {
                if (ctrl.equityLabel) {
                    ctrl.equityLabel.stringValue = equityStr;
                }
                if (ctrl.wssLabel) {
                    ctrl.wssLabel.stringValue = wssStr;
                    ctrl.wssLabel.textColor = [wssStr containsString:@"ON"]
                        ? [NSColor systemGreenColor]
                        : [NSColor systemOrangeColor];
                }
            }
        }
    });
}
