use std::sync::Arc;

use nsh_core::{prelude::*, storage::Storage};

use crate::catalog::{AGENTS, Action, Catalog, Kind, Selection, Skill, Status, Target};
use crate::ui::{self, Tone, theme};

#[derive(Clone, Copy, PartialEq)]
enum Filter {
    All,
    Installed,
    Updates,
}

impl Filter {
    fn matches(self, skill: &Skill) -> bool {
        match self {
            Self::All => true,
            Self::Installed => skill.installs().iter().any(|s| s.managed()),
            Self::Updates => skill.allows(Action::Update),
        }
    }
}

impl Status {
    fn badge(self) -> (&'static str, Tone) {
        match self {
            Self::Available => ("未安装", Tone::Muted),
            Self::Installed => ("已安装", Tone::Success),
            Self::Linked => ("已链接", Tone::Success),
            Self::Update => ("可更新", Tone::Warning),
            Self::Modified => ("已修改", Tone::Warning),
            Self::External => ("未托管", Tone::Muted),
        }
    }
}

/// A skill's state across the targets, for its row and heading.
fn summary(skill: &Skill) -> (SharedString, Tone) {
    let installs = skill.installs();
    let has = |status| installs.contains(&status);
    let total = installs.len();
    let managed = installs.iter().filter(|s| s.managed()).count();
    let leftover = skill.leftovers().contains(&Status::Update);
    if skill.invalid {
        ("异常".into(), Tone::Danger)
    } else if total == 0 {
        ("未选 Agent".into(), Tone::Muted)
    } else if leftover && managed == 0 {
        ("旧版副本".into(), Tone::Warning)
    } else if has(Status::Update) || leftover {
        ("可更新".into(), Tone::Warning)
    } else if has(Status::Modified) {
        ("已修改".into(), Tone::Warning)
    } else if managed == total {
        ("已安装".into(), Tone::Success)
    } else if managed > 0 {
        (format!("已装 {managed}/{total}").into(), Tone::Normal)
    } else if has(Status::External) {
        ("未托管".into(), Tone::Muted)
    } else {
        ("未安装".into(), Tone::Muted)
    }
}

/// The storage key of the picked agents, as [`Selection::names`] writes them.
const CHOSEN: &str = "agents";

#[derive(Clone, Copy)]
struct Manager {
    owner: Owner,
    catalog: Signal<Arc<Catalog>>,
    /// The agents picked as targets; `targets` follows on the next scan.
    chosen: Signal<Selection>,
    /// The selection the rows were scanned for, and its directories: each
    /// skill's `states` line up with them.
    targets: Signal<(Selection, Arc<[Target]>)>,
    picking: Signal<bool>,
    skills: Signal<Vec<Arc<Skill>>>,
    visible: Memo<Vec<Arc<Skill>>>,
    selected: Signal<SharedString>,
    current: Memo<Option<Arc<Skill>>>,
    busy: Signal<bool>,
    message: Signal<SharedString>,
    error: Signal<bool>,
    /// Where the skills came from at the last sync.
    origin: Signal<SharedString>,
}

impl Manager {
    fn new(catalog: Catalog, query: Signal<String>, filter: Signal<Filter>) -> Self {
        let skills = signal(Vec::<Arc<Skill>>::new());
        let selected = signal(SharedString::default());
        let visible = computed(move || {
            let term = query.with(|q| q.trim().to_lowercase());
            let filter = filter.get();
            skills.with(|all| {
                all.iter()
                    .filter(|s| filter.matches(s) && s.matches(&term))
                    .cloned()
                    .collect::<Vec<_>>()
            })
        });
        let current = computed(move || {
            let id = selected.get();
            visible.with(|rows| {
                rows.iter()
                    .find(|s| s.name == id.as_str())
                    .or_else(|| rows.first())
                    .cloned()
            })
        });
        Self {
            owner: Owner::current(),
            // The agents picked last time; the ones on this machine at first.
            chosen: signal(
                Storage::get_item(CHOSEN)
                    .map_or_else(|| catalog.detected(), |names| Selection::parse(&names)),
            ),
            catalog: signal(Arc::new(catalog)),
            targets: signal((Selection::default(), Vec::new().into())),
            picking: signal(false),
            skills,
            visible,
            selected,
            current,
            busy: signal(false),
            message: signal(SharedString::default()),
            error: signal(false),
            origin: signal(SharedString::default()),
        }
    }

    fn pick(self) {
        if !self.busy.get_untracked() {
            self.picking.set(true);
        }
    }

    fn close_picker(self) {
        self.picking.set(false);
        self.sync();
    }

    /// Remembers the picked agents and rescans when they differ from the
    /// scanned ones.
    fn sync(self) {
        let chosen = self.chosen.get_untracked();
        if self.picking.get_untracked() || chosen == self.targets.with_untracked(|t| t.0) {
            return;
        }
        if let Err(error) = Storage::set_item(CHOSEN, chosen.names()) {
            log::warn!("cannot remember the agents: {error:?}");
        }
        self.start(Action::Refresh, false);
    }

    fn chosen_names(self) -> String {
        let chosen = self.chosen.get();
        let names: Vec<_> = (AGENTS.iter().enumerate())
            .filter(|(i, _)| chosen.has(*i))
            .map(|(_, a)| a.name)
            .collect();
        match names.len() {
            0 => "未选择 Agent".to_owned(),
            1..=3 => names.join("、"),
            n => format!("{} 等 {n} 个", names[..2].join("、")),
        }
    }

    /// Runs `action`; a refresh also syncs the skills from their source.
    fn run(self, action: Action) {
        self.start(action, action == Action::Refresh);
    }

    fn start(self, action: Action, fetch: bool) {
        if self.busy.get_untracked() {
            return;
        }
        let skill = self.current.get_untracked();
        if action != Action::Refresh && !skill.as_ref().is_some_and(|s| s.allows(action)) {
            return;
        }
        let catalog = self.catalog.get_untracked();
        let targets = self.targets.with_untracked(|t| t.1.clone());
        let chosen = self.chosen.get_untracked();
        self.busy.set(true);
        self.error.set(false);
        self.message.set(format!("正在{}…", action.label()).into());
        // Filtering can unmount the triggering button before the disk operation completes.
        self.owner.run(|| {
            spawn(async move {
                let result = async {
                    if let (Action::Remove, Some(s)) = (action, &skill) {
                        let mut paths: Vec<String> = (targets.iter().zip(&s.states))
                            .filter(|(_, state)| state.allows(action))
                            .map(|(t, _)| catalog.display(&t.dir.join(&s.name)))
                            .collect();
                        paths.push("以及其他 Agent 中指向它的链接".to_owned());
                        if !ui::confirm_remove(&s.name, &paths).await? {
                            return Ok(None);
                        }
                    }
                    let scan = blocking(move || {
                        let origin = fetch.then(|| catalog.sync());
                        // Apply against the scanned targets the states belong
                        // to, then scan for the agents picked now.
                        let applied = match &skill {
                            Some(s) if action != Action::Refresh => Some(
                                catalog
                                    .apply(s, &targets, action)
                                    .map(|n| format!("已{} {} · {n} 处", action.label(), s.name)),
                            ),
                            _ => None,
                        };
                        let next: Arc<[Target]> = catalog.targets(chosen).into();
                        let rows = catalog.scan(&next);
                        (origin, applied, next, rows)
                    })
                    .await
                    .map_err(|e| e.to_string())?;
                    Ok::<_, String>(Some(scan))
                }
                .await;
                let scanned = batch(|| {
                    self.busy.set(false);
                    let (origin, applied, next, rows) = match result {
                        Ok(Some(scan)) => scan,
                        Ok(None) => {
                            self.message.set("已取消卸载".into());
                            return true;
                        }
                        Err(error) => {
                            self.error.set(true);
                            self.message
                                .set(format!("{}失败 · {error}", action.label()).into());
                            return false;
                        }
                    };
                    let scanned = match rows {
                        Ok(rows) => {
                            self.skills.set(rows);
                            self.targets.set((chosen, next));
                            Ok(())
                        }
                        Err(error) => Err(format!("{error:#}")),
                    };
                    let origin = origin.map(|origin| {
                        origin.inspect(|origin| self.origin.set(origin.clone().into()))
                    });
                    let outcome = match (origin, applied, &scanned) {
                        (Some(Err(error)), ..) | (_, Some(Err(error)), _) => {
                            Err(format!("{error:#}"))
                        }
                        (.., Err(error)) => Err(error.clone()),
                        (_, Some(Ok(message)), Ok(())) => Ok(message),
                        (Some(Ok(origin)), None, Ok(())) => Ok(format!("已同步 · {origin}")),
                        (None, None, Ok(())) => Ok("已刷新技能库".to_owned()),
                    };
                    match outcome {
                        Ok(message) => self.message.set(message.into()),
                        Err(error) => {
                            self.error.set(true);
                            self.message
                                .set(format!("{}失败 · {error}", action.label()).into());
                        }
                    }
                    scanned.is_ok()
                });
                // The agents may have changed while this ran.
                if scanned {
                    self.sync();
                }
            })
        });
    }
}

pub fn screen() -> impl IntoElement {
    let query = signal(String::new());
    let filter = signal(Filter::All);
    let field = element_ref();
    let catalog = match Catalog::local() {
        Ok(catalog) => catalog,
        Err(error) => return ui::heading(error.to_string()).into_element(),
    };
    let manager = Manager::new(catalog, query, filter);
    let wide = computed(|| window().width.0 >= 76.0 * 8.0);
    on_key("f2", move |_| field.focus());
    on_key("f3", move |_| manager.pick());
    on_key("f5", move |_| manager.run(Action::Refresh));
    on_key("f6", move |_| manager.run(Action::Install));
    on_key("f7", move |_| manager.run(Action::Update));
    on_key("f8", move |_| manager.run(Action::Remove));
    on_back_press(move || {
        if !query.with_untracked(String::is_empty) {
            query.set(String::new());
            true
        } else if filter.get_untracked() != Filter::All {
            filter.set(Filter::All);
            true
        } else {
            false
        }
    });
    manager.run(Action::Refresh);

    view()
        .flex_1()
        .bg(|| theme().background)
        .text_color(|| theme().foreground)
        .child(
            view()
                .flex_row()
                .items_center()
                .gap_4()
                .px_6()
                .py_2()
                .bg(|| theme().muted)
                .child(when(wide, || {
                    ui::heading("oh-my-rules").text_color(|| theme().primary)
                }))
                .child(ui::heading("全局技能"))
                .child(ui::action(
                    "F3 目标 Agent",
                    Tone::Normal,
                    manager.busy,
                    move || manager.pick(),
                ))
                .child(
                    view().flex_1().min_w(px(0.0)).child(
                        ui::caption(move || manager.chosen_names())
                            .test_id("chosen")
                            .number_of_lines(1),
                    ),
                )
                .child(ui::action(
                    "F5 刷新",
                    Tone::Normal,
                    manager.busy,
                    move || manager.run(Action::Refresh),
                )),
        )
        .child(
            view()
                .px_6()
                .py_2()
                .gap_2()
                .style_when(wide, |s| s.flex_row().items_center().gap_6())
                .child(ui::choices(
                    "按安装状态筛选",
                    [
                        (Filter::All, "全部"),
                        (Filter::Installed, "已安装"),
                        (Filter::Updates, "可更新"),
                    ],
                    move || filter.get(),
                    || false,
                    move |f| filter.set(f),
                    move |f, label| {
                        let count = manager
                            .skills
                            .with(|all| all.iter().filter(|s| f.matches(s)).count());
                        format!("{label} {count}").into()
                    },
                ))
                .child(
                    view()
                        .flex_row()
                        .items_center()
                        .gap_2()
                        .style_when(wide, |s| s.flex_1())
                        .child(ui::caption("F2"))
                        .child(ui::search(query, field))
                        .child(when(
                            move || !query.with(String::is_empty),
                            move || {
                                ui::action("清空", Tone::Normal, manager.busy, move || {
                                    query.set(String::new())
                                })
                            },
                        )),
                ),
        )
        .child(
            view()
                .flex_1()
                .min_h(px(0.0))
                .border_t_1()
                .border_color(|| theme().border)
                .style_when(wide, |s| s.flex_row())
                .child(directory(manager, wide))
                .child(
                    view()
                        .flex_1()
                        .min_w(px(0.0))
                        .min_h(px(0.0))
                        .test_id("detail")
                        .child(dynamic(move || match manager.current.get() {
                            Some(skill) => details(manager, skill).into_element(),
                            None => view()
                                .flex_1()
                                .items_center()
                                .justify_center()
                                .gap_2()
                                .child(ui::heading(move || {
                                    if manager.busy.get() {
                                        "正在读取技能库…"
                                    } else if manager.error.get() {
                                        "无法读取技能库"
                                    } else if manager.skills.with(Vec::is_empty) {
                                        "技能库为空"
                                    } else if !query.with(String::is_empty) {
                                        "没有匹配的技能"
                                    } else if filter.get() == Filter::Updates {
                                        "没有可更新的技能"
                                    } else {
                                        "尚未安装技能"
                                    }
                                }))
                                .child(ui::caption(move || {
                                    if manager.skills.with(Vec::is_empty) {
                                        "按 F5 重新同步技能"
                                    } else {
                                        "按 Esc 清除搜索或筛选"
                                    }
                                }))
                                .into_element(),
                        })),
                ),
        )
        .child(
            view()
                .px_6()
                .py_2()
                .border_t_1()
                .border_color(|| theme().border)
                .child(
                    text(manager.message)
                        .number_of_lines(2)
                        .text_color(move || {
                            if manager.error.get() {
                                theme().destructive
                            } else {
                                theme().primary
                            }
                        }),
                )
                .child(ui::caption(move || {
                    if wide.get() {
                        "Tab 切换区域    ↑↓ 选择    Enter 执行    F3 目标 Agent    Esc 返回    Ctrl+C 退出"
                    } else {
                        "Tab 切换  ↑↓ 选择  F3 Agent  Esc 返回  Ctrl+C 退出"
                    }
                })),
        )
        .child(ui::panel(
            "目标 Agent",
            manager.picking,
            move || manager.sync(),
            picker(manager),
        ))
        .into_element()
}

/// The agents to install for: detected ones first, each with its skills
/// directory.
fn picker(m: Manager) -> impl IntoElement {
    let catalog = m.catalog.get_untracked();
    let mut order: Vec<usize> = (0..AGENTS.len()).collect();
    order.sort_by_key(|&i| !catalog.places[i].detected);
    view()
        .flex_1()
        .min_h(px(0.0))
        .child(
            view()
                .px_6()
                .py_2()
                .gap_1()
                .bg(|| theme().muted)
                .child(ui::heading("目标 Agent"))
                .child(ui::caption(move || {
                    format!(
                        "已选 {} 个。技能只在 ~/.agents/skills 存一份，其他 Agent 用链接",
                        m.chosen.get().len()
                    )
                })),
        )
        .child(
            scroll().flex_1().child(
                view()
                    .px_4()
                    .py_1()
                    .children(order.into_iter().map(move |i| {
                        let place = &catalog.places[i];
                        let detail = format!(
                            "{} {}{}",
                            if place.linked { "链接放在" } else { "直接读取" },
                            catalog.display(&place.dir),
                            if place.detected { " · 已检测" } else { "" }
                        );
                        ui::check(
                            AGENTS[i].name,
                            move || m.chosen.get().has(i),
                            m.busy,
                            move |on| m.chosen.update(|s| *s = s.with(i, on)),
                            view()
                                .flex_1()
                                .min_w(px(0.0))
                                .child(text(AGENTS[i].name).number_of_lines(1))
                                .child(ui::caption(detail).number_of_lines(1)),
                        )
                    })),
            ),
        )
        .child(
            view()
                .px_6()
                .py_2()
                .gap_3()
                .flex_row()
                .items_center()
                .border_t_1()
                .border_color(|| theme().border)
                .child(ui::action("完成", Tone::Primary, m.busy, move || {
                    m.close_picker()
                }))
                .child(ui::caption("Space 勾选  Esc 关闭")),
        )
}

fn directory(m: Manager, wide: Memo<bool>) -> impl IntoElement {
    view()
        .min_h(px(0.0))
        .test_id("directory")
        .style_when(wide, |s| s.w(px(32.0 * 8.0)).border_r_1())
        .style_when(move || !wide.get(), |s| s.h(px(5.0 * 16.0)).border_b_1())
        .border_color(|| theme().border)
        .child(
            view()
                .px_6()
                .py_2()
                .flex_row()
                .justify_between()
                .child(ui::heading("技能库"))
                .child(ui::caption(move || {
                    format!("{} 项", m.visible.with(Vec::len))
                })),
        )
        .child(
            list(
                move || m.visible.with(Vec::len),
                move |at| {
                    let row = computed(move || m.visible.with(|v| v.get(at.index()).cloned()));
                    let name = move || {
                        row.with(|s| {
                            s.as_ref()
                                .map(|s| SharedString::from(s.name.clone()))
                                .unwrap_or_default()
                        })
                    };
                    ui::row(
                        name,
                        move || {
                            row.with(|s| {
                                s.as_ref()
                                    .map_or((SharedString::default(), Tone::Muted), |s| summary(s))
                            })
                        },
                        move || row.get().is_some() && row.get() == m.current.get(),
                        move || m.selected.set(name()),
                    )
                },
            )
            .keys(move || {
                m.visible
                    .with(|rows| rows.iter().map(|r| r.name.clone()).collect::<Vec<_>>())
            })
            .estimated_item_size(px(16.0))
            .flex_1(),
        )
}

fn details(m: Manager, skill: Arc<Skill>) -> impl IntoElement {
    let (label, tone) = summary(&skill);
    let catalog = m.catalog.get_untracked();
    let targets = m.targets.with_untracked(|t| t.1.clone());
    let has = |status| skill.states.contains(&status);
    let name = skill.name.clone();
    let (about, keywords) = skill
        .description
        .split_once("Keywords:")
        .unwrap_or((&skill.description, ""));
    view()
        .flex_1()
        .min_h(px(0.0))
        .child(
            view()
                .flex_row()
                .gap_3()
                .px_6()
                .py_2()
                .items_center()
                .child(ui::heading(skill.name.clone()).flex_1())
                .child(text(label).text_color(move || tone.ink())),
        )
        .child(
            scroll().flex_1().child(
                view()
                    .px_6()
                    .gap_4()
                    .child(text(about.trim().to_owned()))
                    .child(
                        view()
                            .gap_1()
                            .child(ui::caption("来源"))
                            .child(text(move || {
                                format!("{} · skills/{name}/", m.origin.get())
                            })),
                    )
                    .child((!skill.invalid).then(|| {
                        view()
                            .gap_1()
                            .child(ui::caption(format!(
                                "安装位置 · {} 处",
                                skill.installs().len()
                            )))
                            .child(
                                targets
                                    .is_empty()
                                    .then(|| text("尚未选择 Agent，按 F3 选择")),
                            )
                            // A former directory shows only when it holds the skill.
                            .children(targets.iter().zip(&skill.states).filter(|(target, state)| {
                                target.kind != Kind::Former || **state != Status::Available
                            }).map(|(target, state)| {
                                let (label, tone) = match (target.kind, state) {
                                    (Kind::Former, Status::Update) => ("将删除", Tone::Warning),
                                    _ => state.badge(),
                                };
                                view()
                                    .child(
                                        view()
                                            .flex_row()
                                            .gap_2()
                                            .child(text(target.label()).flex_1().number_of_lines(1))
                                            .child(text(label).text_color(move || tone.ink())),
                                    )
                                    .child(ui::caption(
                                        catalog.display(&target.dir.join(&skill.name)),
                                    ))
                            }))
                    }))
                    .child((!keywords.is_empty()).then(|| {
                        view()
                            .gap_1()
                            .child(ui::caption("关键词"))
                            .child(text(keywords.trim().to_owned()))
                    })),
            ),
        )
        .child(
            view()
                .px_6()
                .py_2()
                .gap_3()
                .flex_row()
                .items_center()
                .children(
                    [Action::Install, Action::Update, Action::Remove]
                        .into_iter()
                        .filter(|a| skill.allows(*a))
                        .map(move |action| {
                            let (label, tone) = match action {
                                Action::Install => ("F6 安装", Tone::Primary),
                                Action::Update => ("F7 更新", Tone::Primary),
                                Action::Remove => ("F8 卸载…", Tone::Danger),
                                Action::Refresh => unreachable!(),
                            };
                            ui::action(label, tone, m.busy, move || m.run(action))
                        }),
                )
                .child(if skill.leftovers().contains(&Status::Update) {
                    Some(ui::caption("旧版装在 Agent 自有目录的副本会在安装或更新后删除"))
                } else if has(Status::Modified) {
                    Some(ui::caption("有本地改动的副本不会更新或卸载"))
                } else if has(Status::External) {
                    Some(ui::caption("同名路径已存在的位置会跳过"))
                } else if !skill.states.is_empty()
                    && skill.states.iter().all(|s| *s == Status::Installed)
                {
                    Some(ui::caption("与来源一致"))
                } else {
                    None
                }),
        )
}
