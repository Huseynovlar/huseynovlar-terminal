"use client"

import * as React from "react"
import { Toast as ToastPrimitive } from "@base-ui/react/toast"
import { cn } from "cn"

import { Button } from "@/components/ui/button"
import { XIcon, CircleCheckIcon, InfoIcon, TriangleAlertIcon, OctagonXIcon, Loader2Icon } from "lucide-react"

const toast = ToastPrimitive.createToastManager()

function ToastProvider({ ...props }: ToastPrimitive.Provider.Props) {
  return <ToastPrimitive.Provider {...props} />
}

function ToastPortal({ ...props }: ToastPrimitive.Portal.Props) {
  return <ToastPrimitive.Portal data-slot="toast-portal" {...props} />
}

function ToastViewport({ className, ...props }: ToastPrimitive.Viewport.Props) {
  return (
    <ToastPrimitive.Viewport
      data-slot="toast-viewport"
      className={cn(
        "pointer-events-none fixed inset-x-4 bottom-4 z-50 mx-auto w-auto max-w-sm outline-none sm:right-4 sm:left-auto sm:mx-0 sm:w-full",
        className
      )}
      {...props}
    />
  )
}

function Toast({ className, ...props }: ToastPrimitive.Root.Props) {
  return (
    <ToastPrimitive.Root
      data-slot="toast"
      className={cn(
        "group/toast pointer-events-auto absolute right-0 bottom-0 z-[calc(1000-var(--toast-index))] w-full origin-bottom overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] text-[var(--text-primary)] will-change-transform outline-none select-none focus-visible:border-[var(--accent-blue)]",
        "[--gap:0.5rem] [--height:var(--toast-frontmost-height,var(--toast-height))] [--offset-y:calc(var(--toast-offset-y)*-1+calc(var(--toast-index)*var(--gap)*-1)+var(--toast-swipe-movement-y))] [--peek:0.5rem] [--scale:calc(max(0,1-(var(--toast-index)*0.06)))] [--shrink:calc(1-var(--scale))]",
        "h-(--height) [transform:translateX(var(--toast-swipe-movement-x))_translateY(calc(var(--toast-swipe-movement-y)-(var(--toast-index)*var(--peek))-(var(--shrink)*var(--height))))_scale(var(--scale))] [transition:transform_260ms_var(--ease-pro),opacity_220ms_var(--ease-pro),height_220ms_var(--ease-pro)]",
        "after:absolute after:top-full after:left-0 after:h-[calc(var(--gap)+1px)] after:w-full after:content-['']",
        "data-expanded:h-(--toast-height) data-expanded:[transform:translateX(var(--toast-swipe-movement-x))_translateY(var(--offset-y))]",
        "data-limited:opacity-0 data-starting-style:opacity-0 data-starting-style:[transform:translateX(28px)_scale(0.98)]",
        "[&[data-ending-style]:not([data-limited]):not([data-swipe-direction])]:opacity-0 [&[data-ending-style]:not([data-limited]):not([data-swipe-direction])]:[transform:translateX(28px)_scale(0.98)]",
        "data-ending-style:data-[swipe-direction=down]:[transform:translateY(calc(var(--toast-swipe-movement-y)+150%))]",
        "data-ending-style:data-[swipe-direction=left]:[transform:translateX(calc(var(--toast-swipe-movement-x)-150%))_translateY(var(--offset-y))]",
        "data-ending-style:data-[swipe-direction=right]:[transform:translateX(calc(var(--toast-swipe-movement-x)+150%))_translateY(var(--offset-y))]",
        "data-ending-style:data-[swipe-direction=up]:[transform:translateY(calc(var(--toast-swipe-movement-y)-150%))]",
        "data-expanded:data-ending-style:data-[swipe-direction=down]:[transform:translateY(calc(var(--toast-swipe-movement-y)+150%))]",
        "data-expanded:data-ending-style:data-[swipe-direction=left]:[transform:translateX(calc(var(--toast-swipe-movement-x)-150%))_translateY(var(--offset-y))]",
        "data-expanded:data-ending-style:data-[swipe-direction=right]:[transform:translateX(calc(var(--toast-swipe-movement-x)+150%))_translateY(var(--offset-y))]",
        "data-expanded:data-ending-style:data-[swipe-direction=up]:[transform:translateY(calc(var(--toast-swipe-movement-y)-150%))]",
        className
      )}
      {...props}
    />
  )
}

function ToastContent({ className, ...props }: ToastPrimitive.Content.Props) {
  return (
    <ToastPrimitive.Content
      data-slot="toast-content"
      className={cn(
        "flex h-full items-center gap-2.5 overflow-hidden px-3 py-2.5 transition-opacity duration-[150ms] ease-[var(--ease-pro)] data-behind:opacity-0 data-expanded:opacity-100",
        className
      )}
      {...props}
    />
  )
}

function ToastTitle({ className, ...props }: ToastPrimitive.Title.Props) {
  return (
    <ToastPrimitive.Title
      data-slot="toast-title"
      className={cn("text-xs font-semibold leading-snug text-[var(--text-primary)]", className)}
      {...props}
    />
  )
}

function ToastDescription({
  className,
  ...props
}: ToastPrimitive.Description.Props) {
  return (
    <ToastPrimitive.Description
      data-slot="toast-description"
      className={cn("line-clamp-2 text-[11px] text-[var(--text-secondary)]", className)}
      {...props}
    />
  )
}

function ToastAction({
  className,
  render = <Button variant="outline" size="sm" />,
  ...props
}: ToastPrimitive.Action.Props) {
  return (
    <ToastPrimitive.Action
      data-slot="toast-action"
      render={render}
      className={cn("shrink-0", className)}
      {...props}
    />
  )
}

function ToastClose({
  className,
  children,
  render = <Button variant="ghost" size="icon-sm" />,
  ...props
}: ToastPrimitive.Close.Props) {
  return (
    <ToastPrimitive.Close
      data-slot="toast-close"
      aria-label="Закрыть уведомление"
      render={render}
      className={cn(
        "relative shrink-0 text-[var(--text-muted)] after:absolute after:-inset-2 after:content-[''] hover:text-[var(--text-primary)]",
        className
      )}
      {...props}
    >
      {children ?? (
        <XIcon aria-hidden="true" />
      )}
    </ToastPrimitive.Close>
  )
}

function ToastIcon({ type }: { type: string | undefined }) {
  let icon: React.ReactNode = null

  if (type === "success") {
    icon = (
      <CircleCheckIcon className="text-[var(--bull)]" aria-hidden="true" />
    )
  }

  if (type === "info") {
    icon = (
      <InfoIcon className="text-[var(--accent-blue)]" aria-hidden="true" />
    )
  }

  if (type === "warning") {
    icon = (
      <TriangleAlertIcon className="text-[var(--accent-amber)]" aria-hidden="true" />
    )
  }

  if (type === "error") {
    icon = (
      <OctagonXIcon className="text-[var(--bear)]" aria-hidden="true" />
    )
  }

  if (type === "loading") {
    icon = (
      <Loader2Icon className="animate-spin text-[var(--accent-blue)]" aria-hidden="true" />
    )
  }

  if (!icon) {
    return null
  }

  return (
    <span
      data-slot="toast-icon"
      className="shrink-0 [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-4"
    >
      {icon}
    </span>
  )
}

import { CheckIcon, CopyIcon, RotateCcwIcon } from "lucide-react"
import { copyFullErrorReport, logTerminalError, type ErrorLogEntry } from "@/lib/error-logger"

function ToastErrorCopyButton({ entry }: { entry: ErrorLogEntry }) {
  const [copied, setCopied] = React.useState(false)
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation()
        void copyFullErrorReport(entry).then((ok) => {
          if (ok) {
            setCopied(true)
            window.setTimeout(() => setCopied(false), 1200)
          }
        })
      }}
      className="ht-pressable mt-1 inline-flex h-6 w-fit items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 text-[10px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-blue)]"
    >
      {copied ? (
        <CheckIcon key="check" className="ht-copy-morph size-3 text-[var(--bull)]" />
      ) : (
        <CopyIcon key="copy" className="size-3" />
      )}
      <span>{copied ? "Скопировано" : "Копировать полную ошибку"}</span>
    </button>
  )
}

function ToastList() {
  const { toasts } = ToastPrimitive.useToastManager()

  return toasts.map((toastItem) => {
    const meta = toastItem.data as
      | {
          onClick?: () => void
          highImpact?: boolean
          errorEntry?: ErrorLogEntry
          onUndo?: () => void
        }
      | undefined
    const isClickable = typeof meta?.onClick === "function"
    const timeoutMs =
      typeof toastItem.timeout === "number" && toastItem.timeout > 0
        ? toastItem.timeout
        : toastItem.type === "loading"
          ? 0
          : 5000
    const progressColor =
      meta?.highImpact || toastItem.type === "error"
        ? "bg-[var(--bear)]"
        : toastItem.type === "success"
          ? "bg-[var(--bull)]"
          : toastItem.type === "warning"
            ? "bg-[var(--accent-amber)]"
            : "bg-[var(--accent-blue)]"

    return (
      <Toast
        key={toastItem.id}
        toast={toastItem}
        className={cn(
          meta?.highImpact && "border-l-2 border-l-[var(--bear)]",
          toastItem.type === "error" && "border-l-2 border-l-[var(--bear)]",
          isClickable && "cursor-pointer hover:border-[var(--accent-blue)]"
        )}
        onClick={
          isClickable
            ? () => {
                meta?.onClick?.()
                toast.close(toastItem.id)
              }
            : undefined
        }
      >
        <ToastContent>
          <ToastIcon type={toastItem.type} />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <ToastTitle />
            <ToastDescription />
            {toastItem.type === "error" && meta?.errorEntry ? (
              <ToastErrorCopyButton entry={meta.errorEntry} />
            ) : null}
            {typeof meta?.onUndo === "function" ? (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  meta.onUndo?.()
                  toast.close(toastItem.id)
                }}
                className="ht-pressable mt-1 inline-flex h-6 w-fit items-center gap-1 rounded-[4px] border border-[var(--accent-blue)] bg-[var(--bg-elevated)] px-2 text-[10px] font-medium text-[var(--accent-blue)]"
              >
                <RotateCcwIcon className="size-3" />
                <span>Отменить (⌘Z)</span>
              </button>
            ) : null}
          </div>
          <ToastAction />
          <ToastClose onClick={(e) => e.stopPropagation()} />
        </ToastContent>
        {timeoutMs > 0 ? (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] bg-[var(--border-subtle)]/40"
          >
            <div
              className={cn("ht-toast-progress-bar h-full w-full opacity-85", progressColor)}
              style={{ animationDuration: `${timeoutMs}ms` }}
            />
          </div>
        ) : null}
      </Toast>
    )
  })
}

function Toaster({
  children,
  toastManager = toast,
  ...props
}: ToastPrimitive.Provider.Props) {
  return (
    <ToastProvider toastManager={toastManager} {...props}>
      {children}
      <ToastPortal>
        <ToastViewport>
          <ToastList />
        </ToastViewport>
      </ToastPortal>
    </ToastProvider>
  )
}

const createToastManager = ToastPrimitive.createToastManager
const useToastManager = ToastPrimitive.useToastManager

const notify = {
  success: (title: string, description?: string) =>
    toast.add({ title, description, type: "success" }),
  error: (title: string, description?: string, errorEntry?: ErrorLogEntry) => {
    const entry =
      errorEntry ??
      logTerminalError({
        category: "UI Crash",
        message: description ? `${title}: ${description}` : title,
        context: "toast.error",
      })
    return toast.add({
      title,
      description,
      type: "error",
      timeout: 7000,
      data: { errorEntry: entry },
    })
  },
  info: (title: string, description?: string) =>
    toast.add({ title, description, type: "info" }),
  warning: (title: string, description?: string) =>
    toast.add({ title, description, type: "warning" }),
  undo: (title: string, description: string, onUndo: () => void) =>
    toast.add({
      title,
      description,
      type: "info",
      timeout: 5000,
      data: { onUndo },
    }),
  highImpactNews: (title: string, description: string, onClick: () => void) =>
    toast.add({
      title,
      description,
      type: "warning",
      timeout: 9000,
      data: { onClick, highImpact: true },
    }),
}

export {
  Toaster,
  Toast,
  ToastAction,
  ToastClose,
  ToastContent,
  ToastDescription,
  ToastPortal,
  ToastProvider,
  ToastTitle,
  ToastViewport,
  createToastManager,
  notify,
  toast,
  useToastManager,
}
